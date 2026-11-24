-- =============================================================================
-- 资产管理系统 · PostgreSQL 15+ 生产模式（I1）
-- 设计要点：
--   1) 领域层 core.js / api.js 以「聚合快照」工作，仓储层用 JSONB payload 承载完整行，
--      关键约束用 GENERATED 列 + 表达式索引 / 部分唯一索引落到 DB 侧兜底。
--   2) 五受控字段（location_id / custodian_id / user_id / status / epc_current）
--      由触发器拦截「绕过单据服务的直连改表」，应用写入需 SET app.service。
--   3) read_log 只追加、按月 RANGE 分区、保留 >= 3 年（分区只读归档）。
--   4) 跨系统主键恒为 asset_code；ITSM 无 CI 库，itsm_ci_id 列恒为 NULL。
-- 本地验证：node engineering/src/store.js --init（PGlite，PG 16 方言）
-- =============================================================================

CREATE SCHEMA IF NOT EXISTS asset;
SET search_path TO asset, public;

-- ---------- 系统状态（meta / settings 两个单例对象） ----------
CREATE TABLE IF NOT EXISTS system_state (
  key         text PRIMARY KEY,
  payload     jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- ---------- 登录账号与 RBAC ----------
CREATE TABLE IF NOT EXISTS app_user (
  emp_id        text PRIMARY KEY,
  name          text NOT NULL,
  role          text NOT NULL,
  password_hash text NOT NULL,           -- scrypt$<salt>$<hash>，禁止明文；AD 账号恒为 AD_BIND_ONLY$
  active        boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  -- v0.5：AD 域控账号供给 + 默认超级管理员引导
  source             text NOT NULL DEFAULT 'LOCAL',        -- LOCAL_BOOTSTRAP / LOCAL / AD
  ad_object_guid     text,
  must_change_password boolean NOT NULL DEFAULT false,
  protected          boolean NOT NULL DEFAULT false,      -- 超管引导账号：不可停用 / 不可删除
  last_ad_sync_at    timestamptz
);
-- 已有库平滑升级（PGlite / PG 均支持 ADD COLUMN IF NOT EXISTS）
ALTER TABLE app_user ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'LOCAL';
ALTER TABLE app_user ADD COLUMN IF NOT EXISTS ad_object_guid text;
ALTER TABLE app_user ADD COLUMN IF NOT EXISTS must_change_password boolean NOT NULL DEFAULT false;
ALTER TABLE app_user ADD COLUMN IF NOT EXISTS protected boolean NOT NULL DEFAULT false;
ALTER TABLE app_user ADD COLUMN IF NOT EXISTS last_ad_sync_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS uq_app_user_ad_guid ON app_user (ad_object_guid) WHERE ad_object_guid IS NOT NULL;
CREATE TABLE IF NOT EXISTS auth_audit (
  id          bigserial PRIMARY KEY,
  emp_id      text,
  action      text NOT NULL,
  result      text NOT NULL,
  ip          text,
  at          timestamptz NOT NULL DEFAULT now()
);

-- ---------- 通用实体表：pk = 业务主键或内容哈希，payload = 完整行 ----------
-- 说明：以下表结构统一，便于 Unit of Work 做 diff 提交；需要约束的表另加生成列。
CREATE TABLE IF NOT EXISTS location (
  pk text PRIMARY KEY, payload jsonb NOT NULL,
  location_id text GENERATED ALWAYS AS (payload->>'location_id') STORED,
  parent_id   text GENERATED ALWAYS AS (payload->>'parent_id')   STORED,
  room_code   text GENERATED ALWAYS AS (payload->>'room_code')   STORED
);
-- 现有房间编号复用：同父节点下唯一（各楼都可能有 101 室），不是全局唯一
CREATE UNIQUE INDEX IF NOT EXISTS uq_location_room ON location (parent_id, room_code) WHERE room_code IS NOT NULL;

CREATE TABLE IF NOT EXISTS employee_ref (pk text PRIMARY KEY, payload jsonb NOT NULL);

CREATE TABLE IF NOT EXISTS asset (
  pk text PRIMARY KEY, payload jsonb NOT NULL,
  asset_code    text GENERATED ALWAYS AS (payload->>'asset_code')    STORED,
  sn            text GENERATED ALWAYS AS (payload->>'sn')            STORED,
  status        text GENERATED ALWAYS AS (payload->>'status')        STORED,
  location_id   text GENERATED ALWAYS AS (payload->>'location_id')   STORED,
  custodian_id  text GENERATED ALWAYS AS (payload->>'custodian_id')  STORED,
  user_id       text GENERATED ALWAYS AS (payload->>'user_id')       STORED,
  epc_current   text GENERATED ALWAYS AS (payload->>'epc_current')   STORED,
  itsm_ci_id    text GENERATED ALWAYS AS (payload->>'itsm_ci_id')    STORED,
  version       integer GENERATED ALWAYS AS ((payload->>'version')::integer) STORED,
  CONSTRAINT ck_asset_no_ci CHECK (itsm_ci_id IS NULL),
  CONSTRAINT ck_asset_version CHECK (version >= 1)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_asset_code ON asset (asset_code);     -- 编码永不复用
CREATE UNIQUE INDEX IF NOT EXISTS uq_asset_sn   ON asset (sn);
CREATE INDEX        IF NOT EXISTS ix_asset_loc  ON asset (location_id);
CREATE INDEX        IF NOT EXISTS ix_asset_epc  ON asset (epc_current);

CREATE TABLE IF NOT EXISTS asset_tag_mapping (
  pk text PRIMARY KEY, payload jsonb NOT NULL,
  asset_code text GENERATED ALWAYS AS (payload->>'asset_code') STORED,
  epc        text GENERATED ALWAYS AS (payload->>'epc')        STORED,
  status     text GENERATED ALWAYS AS (payload->>'status')     STORED
);
-- 一个资产当前只有一条有效绑定 / 一个 EPC 只能绑定一台资产
CREATE UNIQUE INDEX IF NOT EXISTS uq_mapping_asset_bound ON asset_tag_mapping (asset_code) WHERE status = 'BOUND';
CREATE UNIQUE INDEX IF NOT EXISTS uq_mapping_epc_bound   ON asset_tag_mapping (epc)        WHERE status = 'BOUND';

CREATE TABLE IF NOT EXISTS tag_binding_history (pk text PRIMARY KEY, payload jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS epc_blacklist (
  pk text PRIMARY KEY, payload jsonb NOT NULL,
  epc text GENERATED ALWAYS AS (payload->>'epc') STORED UNIQUE
);

-- read_log：只追加、按月分区（分区不是为了性能，是为了保留 >=3 年 + 历史分区只读归档）
CREATE TABLE IF NOT EXISTS read_log (
  pk          text NOT NULL,
  payload     jsonb NOT NULL,
  read_time   timestamptz NOT NULL,
  device_id   text GENERATED ALWAYS AS (payload->>'device_id') STORED,
  epc         text GENERATED ALWAYS AS (payload->>'epc')       STORED,
  task_no     text GENERATED ALWAYS AS (payload->>'task_no')   STORED,
  PRIMARY KEY (pk, read_time)
) PARTITION BY RANGE (read_time);
CREATE UNIQUE INDEX IF NOT EXISTS uq_read_idem ON read_log (device_id, epc, read_time, task_no);
CREATE INDEX        IF NOT EXISTS ix_read_epc  ON read_log (epc);

DO $$
DECLARE m date := date '2025-01-01';
BEGIN
  WHILE m < date '2029-01-01' LOOP
    EXECUTE format('CREATE TABLE IF NOT EXISTS read_log_%s PARTITION OF read_log FOR VALUES FROM (%L) TO (%L)',
      to_char(m, 'YYYYMM'), m, (m + interval '1 month')::date);
    m := (m + interval '1 month')::date;
  END LOOP;
END $$;

CREATE TABLE IF NOT EXISTS inventory_task (
  pk text PRIMARY KEY, payload jsonb NOT NULL,
  task_no text GENERATED ALWAYS AS (payload->>'task_no') STORED UNIQUE,
  status  text GENERATED ALWAYS AS (payload->>'status')  STORED
);
CREATE TABLE IF NOT EXISTS physical_count_record (
  pk text PRIMARY KEY, payload jsonb NOT NULL,
  task_no    text GENERATED ALWAYS AS (payload->>'task_no')    STORED,
  asset_code text GENERATED ALWAYS AS (payload->>'asset_code') STORED
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_count_record ON physical_count_record (task_no, asset_code);

CREATE TABLE IF NOT EXISTS difference_order (
  pk text PRIMARY KEY, payload jsonb NOT NULL,
  diff_no        text GENERATED ALWAYS AS (payload->>'diff_no')        STORED UNIQUE,
  approval_status text GENERATED ALWAYS AS (payload->>'approval_status') STORED,
  diff_type      text GENERATED ALWAYS AS (payload->>'diff_type')      STORED,
  approver_id    text GENERATED ALWAYS AS (payload->>'approver_id')    STORED,
  version        integer GENERATED ALWAYS AS ((payload->>'version')::integer) STORED
);
CREATE TABLE IF NOT EXISTS business_doc (
  pk text PRIMARY KEY, payload jsonb NOT NULL,
  doc_no text GENERATED ALWAYS AS (payload->>'doc_no') STORED UNIQUE,
  status text GENERATED ALWAYS AS (payload->>'status') STORED
);
CREATE TABLE IF NOT EXISTS inventory_plan (
  pk text PRIMARY KEY, payload jsonb NOT NULL,
  plan_no text GENERATED ALWAYS AS (payload->>'plan_no') STORED UNIQUE
);
CREATE TABLE IF NOT EXISTS hr_event         (pk text PRIMARY KEY, payload jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS itsm_event       (pk text PRIMARY KEY, payload jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS return_order     (pk text PRIMARY KEY, payload jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS metric_snapshot  (pk text PRIMARY KEY, payload jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS audit_log        (pk text PRIMARY KEY, payload jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS migration_batch  (pk text PRIMARY KEY, payload jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS custodian_assignment (pk text PRIMARY KEY, payload jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS location_tree_batch  (pk text PRIMARY KEY, payload jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS hr_sync_log (
  pk text PRIMARY KEY, payload jsonb NOT NULL,
  batch_no text GENERATED ALWAYS AS (payload->>'batchNo') STORED UNIQUE
);

-- ---------- 五受控字段：DB 侧最后一道兜底 ----------
-- 应用写入（Unit of Work）必须先 SET LOCAL app.service = 'state-machine'；
-- 运维直连改表时 current_setting 为空，改受控字段直接报错。
CREATE OR REPLACE FUNCTION asset_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('app.service', true) IS DISTINCT FROM 'state-machine' THEN
    IF (NEW.payload->>'status')       IS DISTINCT FROM (OLD.payload->>'status')
      OR (NEW.payload->>'location_id')  IS DISTINCT FROM (OLD.payload->>'location_id')
      OR (NEW.payload->>'custodian_id') IS DISTINCT FROM (OLD.payload->>'custodian_id')
      OR (NEW.payload->>'user_id')      IS DISTINCT FROM (OLD.payload->>'user_id')
      OR (NEW.payload->>'epc_current')  IS DISTINCT FROM (OLD.payload->>'epc_current')
    THEN
      RAISE EXCEPTION 'GUARDED_FIELD_DIRECT_UPDATE: 受控字段只能由单据/映射服务写入';
    END IF;
  END IF;
  NEW.payload := jsonb_set(NEW.payload, '{updated_at}', to_jsonb(to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')));
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_asset_guard ON asset;
CREATE TRIGGER trg_asset_guard BEFORE UPDATE ON asset FOR EACH ROW EXECUTE FUNCTION asset_guard();

-- 只追加表禁止 UPDATE / DELETE（read_log / 绑定历史 / 审计 / 指标快照）
CREATE OR REPLACE FUNCTION append_only_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'APPEND_ONLY: 表 % 只允许 INSERT，禁止 %', TG_TABLE_NAME, TG_OP;
END $$;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['tag_binding_history','audit_log','metric_snapshot','read_log'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_append_only ON %I', t);
    EXECUTE format('CREATE TRIGGER trg_append_only BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION append_only_guard()', t);
  END LOOP;
END $$;

-- ---------- I2：设备到位、粘贴式标签 POC、PDA 回传凭据 ----------
CREATE TABLE IF NOT EXISTS device_registry (
  device_id   text PRIMARY KEY,
  kind        text NOT NULL CHECK (kind IN ('PDA','ISSUER','PRINTER')),
  model       text,
  status      text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','ARRIVED','RETIRED')),
  arrived_at  timestamptz,
  station     text,
  note        text,
  CONSTRAINT ck_i2_gate CHECK (status <> 'ARRIVED' OR arrived_at IS NOT NULL)
);
CREATE TABLE IF NOT EXISTS poc_record (
  id            bigserial PRIMARY KEY,
  batch_no      text NOT NULL,
  tag_group     text NOT NULL CHECK (tag_group IN ('HARD_ADHESIVE','FLEX_ADHESIVE','PLAIN_ADHESIVE')),
  site_key      text NOT NULL,
  sample_count  integer NOT NULL CHECK (sample_count > 0),
  read_count    integer NOT NULL CHECK (read_count >= 0),
  mount_method  text NOT NULL DEFAULT 'ADHESIVE_ONLY' CHECK (mount_method = 'ADHESIVE_ONLY'),
  adhesion_72h  boolean NOT NULL DEFAULT false,
  rssi_avg      numeric(6,2),
  operator_id   text,
  tested_at     timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS upload_receipt (
  receipt_id  bigserial PRIMARY KEY,
  task_no     text NOT NULL,
  device_id   text NOT NULL,
  idem_key    text NOT NULL,
  accepted_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (task_no, device_id, idem_key)
);
CREATE TABLE IF NOT EXISTS pda_photo (
  photo_id    text PRIMARY KEY,
  task_no     text NOT NULL,
  asset_code  text,
  path        text NOT NULL,
  bytes       integer,
  uploaded_at timestamptz NOT NULL DEFAULT now()
);

-- ---------- I3/I4：调度、指标快照、死信、并行期 ----------
CREATE TABLE IF NOT EXISTS schedule_log (
  id        bigserial PRIMARY KEY,
  job       text NOT NULL,
  ran_at    timestamptz NOT NULL DEFAULT now(),
  status    text NOT NULL,
  detail    jsonb,
  UNIQUE (job, ran_at)
);
CREATE TABLE IF NOT EXISTS dead_letter (
  id          bigserial PRIMARY KEY,
  channel     text NOT NULL CHECK (channel IN ('HR','ITSM','AD')),
  event_id    text NOT NULL,
  payload     jsonb NOT NULL,
  error       text NOT NULL,
  attempts    integer NOT NULL DEFAULT 1,
  replayed_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (channel, event_id)
);
CREATE TABLE IF NOT EXISTS report_export (
  id          bigserial PRIMARY KEY,
  report_code text NOT NULL,
  file_name   text NOT NULL,
  row_count   integer NOT NULL,
  generated_by text,
  generated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS parallel_diff (
  id          bigserial PRIMARY KEY,
  batch_no    text NOT NULL,
  asset_code  text NOT NULL,
  legacy_code text,
  diff_type   text NOT NULL,
  detail      jsonb,
  checked_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (batch_no, asset_code, diff_type)
);

-- =============================================================================
-- v0.5：AD 域控实时同步 + 默认配置中心（只追加表 + 账号投影）
-- 领域层以「聚合快照 + 数组」工作，以下表统一 pk/payload 结构供 Unit of Work 提交。
-- =============================================================================
CREATE TABLE IF NOT EXISTS ad_account (
  pk text PRIMARY KEY, payload jsonb NOT NULL,
  emp_id         text GENERATED ALWAYS AS (payload->>'emp_id') STORED,
  object_guid    text GENERATED ALWAYS AS (payload->>'object_guid') STORED,
  active         boolean GENERATED ALWAYS AS ((payload->>'active')::boolean) STORED,
  role           text GENERATED ALWAYS AS (payload->>'role') STORED
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_ad_account_guid ON ad_account (object_guid) WHERE object_guid IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_ad_account_role ON ad_account (role);

-- 注意：text→timestamptz 转换是 STABLE 而非 IMMUTABLE，不能用作 GENERATED 列；
-- 时间字段保留在 payload 内，查询时用 (payload->>'received_at')::timestamptz 显式转换。
CREATE TABLE IF NOT EXISTS ad_change_event (
  pk text PRIMARY KEY, payload jsonb NOT NULL,
  event_id     text GENERATED ALWAYS AS (payload->>'event_id') STORED,
  object_guid  text GENERATED ALWAYS AS (payload->>'object_guid') STORED,
  usn          bigint GENERATED ALWAYS AS ((payload->>'usn')::bigint) STORED
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_ad_event_id ON ad_change_event (event_id);
CREATE INDEX IF NOT EXISTS ix_ad_event_usn ON ad_change_event (usn);

CREATE TABLE IF NOT EXISTS ad_sync_log (
  pk text PRIMARY KEY, payload jsonb NOT NULL,
  batch_no  text GENERATED ALWAYS AS (payload->>'batch_no') STORED,
  mode      text GENERATED ALWAYS AS (payload->>'mode') STORED
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_ad_sync_batch ON ad_sync_log (batch_no);

CREATE TABLE IF NOT EXISTS config_change_log (
  pk text PRIMARY KEY, payload jsonb NOT NULL,
  change_key text GENERATED ALWAYS AS (payload->>'key') STORED,
  actor      text GENERATED ALWAYS AS (payload->>'actor') STORED
);

-- AD 同步指标视图：端到端延迟与账号覆盖率（只从表取数，禁止人工填报）
CREATE OR REPLACE VIEW v_ad_sync_lag AS
SELECT COALESCE(MAX((payload->>'lagMs')::numeric), 0) AS value
FROM system_state WHERE key = 'ad_dir_state';
CREATE OR REPLACE VIEW v_ad_account_coverage AS
SELECT CASE WHEN (SELECT count(*) FROM employee_ref) = 0 THEN 0
            ELSE round((SELECT count(*) FROM ad_account WHERE active)::numeric /
                       (SELECT count(*) FROM employee_ref)::numeric * 100, 2) END AS value;

-- v0.5 只追加表触发器：必须放在表创建之后（上面的 DO 块在文件前段执行）
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ad_change_event','ad_sync_log','config_change_log'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_append_only ON %I', t);
    EXECUTE format('CREATE TRIGGER trg_append_only BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION append_only_guard()', t);
  END LOOP;
END $$;
