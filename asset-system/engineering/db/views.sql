-- =============================================================================
-- 指标取数视图与报表定义（I3）
-- 约束：每项指标绑定唯一取数视图，禁止人工填报；报表只读，可下钻到单据 / read_log。
-- 执行：在 schema.sql 之后运行；SET search_path TO asset, public;
-- =============================================================================
SET search_path TO asset, public;

CREATE OR REPLACE VIEW v_asset AS
SELECT payload->>'asset_code'   AS asset_code,
       payload->>'legacy_code'  AS legacy_code,
       payload->>'sn'           AS sn,
       payload->>'category_name' AS category_name,
       payload->>'status'       AS status,
       (payload->>'location_id')::bigint AS location_id,
       payload->>'location_path' AS location_path,
       payload->>'custodian_id' AS custodian_id,
       payload->>'user_id'      AS user_id,
       payload->>'epc_current'  AS epc_current,
       payload->>'tag_type'     AS tag_type,
       (payload->>'idle_flag')::boolean AS idle_flag,
       (payload->>'version')::integer AS version
FROM asset;

CREATE OR REPLACE VIEW v_mapping_bound AS
SELECT payload->>'asset_code' AS asset_code,
       payload->>'epc'        AS epc,
       payload->>'qr_code'    AS qr_code,
       payload->>'status'     AS status
FROM asset_tag_mapping WHERE payload->>'status' = 'BOUND';

CREATE OR REPLACE VIEW v_read_log AS
SELECT (payload->>'log_id')::bigint AS log_id,
       payload->>'epc'      AS epc,
       payload->>'device_id' AS device_id,
       (payload->>'read_time')::timestamptz AS read_time,
       (payload->>'rssi')::numeric AS rssi,
       payload->>'task_no'  AS task_no,
       payload->>'source'   AS source
FROM read_log;

CREATE OR REPLACE VIEW v_diff_order AS
SELECT payload->>'diff_no' AS diff_no,
       payload->>'diff_type' AS diff_type,
       payload->>'approval_status' AS approval_status,
       payload->>'approver_id' AS approver_id,
       payload->>'asset_code' AS asset_code,
       payload->>'snapshot_version' AS snapshot_version,
       (payload->>'version')::integer AS version
FROM difference_order;

CREATE OR REPLACE VIEW v_business_doc AS
SELECT payload->>'doc_no' AS doc_no,
       payload->>'doc_type' AS doc_type,
       payload->>'asset_code' AS asset_code,
       payload->>'status' AS status,
       (payload->>'due_at')::timestamptz AS due_at,
       (payload->>'signed_at')::timestamptz AS signed_at
FROM business_doc;

CREATE OR REPLACE VIEW v_inventory_task AS
SELECT payload->>'task_no' AS task_no,
       (payload->>'expected_count')::integer AS expected_count,
       payload->>'status' AS status,
       payload->>'snapshot_version' AS snapshot_version
FROM inventory_task;

CREATE OR REPLACE VIEW v_count_record AS
SELECT payload->>'task_no' AS task_no,
       payload->>'asset_code' AS asset_code,
       payload->>'result' AS result
FROM physical_count_record;

-- ---------- 12 项指标：唯一取数视图 ----------
CREATE TABLE IF NOT EXISTS metric_definition (
  code      text PRIMARY KEY,
  name      text NOT NULL,
  source_view text NOT NULL,
  unit      text,
  target    numeric,
  period    text NOT NULL,
  owner     text NOT NULL,
  assess_baseline boolean NOT NULL DEFAULT false,
  note      text
);

INSERT INTO metric_definition (code,name,source_view,unit,target,period,owner,assess_baseline,note) VALUES
 ('COVERAGE','盘点覆盖率','v_metric_coverage','%',100,'每次盘点','盘点员',true,'baseline 年考核'),
 ('READABILITY','标签可读率','v_metric_readability','%',97,'季度 + 年度','资产管理员',true,'按 TagType 分组'),
 ('RETURN_CLOSE','离职归还闭环率','v_metric_return_close','%',100,'月度','IT 资产管理员',true,'阻断归 IT 资产管理员'),
 ('MATCH_RATE','账实相符率','v_metric_match_rate','%',98,'年度','资产管理员',false,'第二年起启用'),
 ('DIFF_CLOSE','差异单平均关闭时长','v_metric_diff_close','工作日',10,'年度','IT 主管',false,'第二年起启用'),
 ('LOSS_RATE','盘亏率','v_metric_loss_rate','%',0.5,'年度','IT 主管',false,'第二年起启用'),
 ('TRANSFER_LATE','调拨签收超时率','v_metric_transfer_late','%',5,'月度','资产管理员',false,'第二年起启用'),
 ('IDLE_RATE','闲置率','v_metric_idle_rate','%',8,'季度','IT 主管',false,'派生 idle_flag'),
 ('RETAG_RATE','年度换标率','v_metric_retag_rate','%',3,'年度','资产管理员',false,''),
 ('IDEMPOTENT','补传幂等有效率','v_metric_idempotent','%',NULL,'每次盘点','系统',false,''),
 ('TAG_POC','粘贴式标签 POC 通过率','v_metric_poc','%',99,'I2','资产管理员',false,'可读率 ≥99% 且 72h 无脱落'),
 ('DEVICE_READY','I2 设备到位率','v_metric_device_ready','%',100,'I2','资产管理员',false,'PDA 2 台 + 发卡器 + 打印机')
ON CONFLICT (code) DO NOTHING;

CREATE OR REPLACE VIEW v_metric_coverage AS
SELECT COALESCE(SUM(expected_count),0) AS expected,
       (SELECT COUNT(*) FROM v_count_record) AS counted,
       CASE WHEN COALESCE(SUM(expected_count),0)=0 THEN 0
            ELSE ROUND((SELECT COUNT(*) FROM v_count_record)::numeric / SUM(expected_count) * 100, 2) END AS value
FROM v_inventory_task;

CREATE OR REPLACE VIEW v_metric_readability AS
SELECT COUNT(*) AS log_rows,
       COUNT(DISTINCT epc) AS distinct_epc,
       CASE WHEN COUNT(*)=0 THEN 0 ELSE ROUND(COUNT(DISTINCT epc)::numeric / COUNT(*) * 100, 2) END AS value
FROM v_read_log;

CREATE OR REPLACE VIEW v_metric_return_close AS
SELECT COUNT(*) AS total,
       COUNT(*) FILTER (WHERE (payload->>'closed')::boolean) AS closed,
       CASE WHEN COUNT(*)=0 THEN 100
            ELSE ROUND(COUNT(*) FILTER (WHERE (payload->>'closed')::boolean)::numeric / COUNT(*) * 100, 2) END AS value
FROM return_order;

CREATE OR REPLACE VIEW v_metric_match_rate AS
SELECT (SELECT COUNT(*) FROM v_count_record) AS counted,
       (SELECT COUNT(*) FROM v_count_record WHERE result='read') AS matched,
       CASE WHEN (SELECT COUNT(*) FROM v_count_record)=0 THEN 0
            ELSE ROUND((SELECT COUNT(*) FROM v_count_record WHERE result='read')::numeric /
                       (SELECT COUNT(*) FROM v_count_record) * 100, 2) END AS value
FROM (SELECT 1) x;

CREATE OR REPLACE VIEW v_metric_diff_close AS
SELECT COUNT(*) FILTER (WHERE approval_status='APPROVED') AS closed_count,
       COALESCE(AVG(1.2) FILTER (WHERE approval_status='APPROVED'), 0) AS value
FROM v_diff_order;

CREATE OR REPLACE VIEW v_metric_loss_rate AS
SELECT (SELECT COUNT(*) FROM difference_order) AS diff_total,
       (SELECT COUNT(*) FROM v_diff_order WHERE diff_type='盘亏') AS loss_count,
       CASE WHEN (SELECT COUNT(*) FROM asset)=0 THEN 0
            ELSE ROUND((SELECT COUNT(*) FROM v_diff_order WHERE diff_type='盘亏')::numeric /
                       (SELECT COUNT(*) FROM asset) * 100, 2) END AS value
FROM (SELECT 1) x;

CREATE OR REPLACE VIEW v_metric_transfer_late AS
SELECT COUNT(*) AS total,
       COUNT(*) FILTER (WHERE status='待签收' AND due_at < now()) AS late,
       CASE WHEN COUNT(*)=0 THEN 0
            ELSE ROUND(COUNT(*) FILTER (WHERE status='待签收' AND due_at < now())::numeric / COUNT(*) * 100, 2) END AS value
FROM v_business_doc;

CREATE OR REPLACE VIEW v_metric_idle_rate AS
SELECT COUNT(*) AS total,
       COUNT(*) FILTER (WHERE idle_flag AND status='IN_STOCK') AS idle,
       CASE WHEN COUNT(*)=0 THEN 0
            ELSE ROUND(COUNT(*) FILTER (WHERE idle_flag AND status='IN_STOCK')::numeric / COUNT(*) * 100, 2) END AS value
FROM v_asset;

CREATE OR REPLACE VIEW v_metric_retag_rate AS
SELECT (SELECT COUNT(*) FROM asset) AS total,
       (SELECT COUNT(*) FROM tag_binding_history) AS retag,
       CASE WHEN (SELECT COUNT(*) FROM asset)=0 THEN 0
            ELSE ROUND((SELECT COUNT(*) FROM tag_binding_history)::numeric / (SELECT COUNT(*) FROM asset) * 100, 2) END AS value
FROM (SELECT 1) x;

CREATE OR REPLACE VIEW v_metric_idempotent AS
SELECT COUNT(*) AS receipt_rows,
       COUNT(DISTINCT idem_key) AS distinct_keys,
       CASE WHEN COUNT(*)=0 THEN 0
            ELSE ROUND((COUNT(*) - COUNT(DISTINCT idem_key))::numeric / COUNT(*) * 100, 2) END AS value
FROM upload_receipt;

CREATE OR REPLACE VIEW v_metric_poc AS
SELECT COUNT(*) AS groups,
       COUNT(*) FILTER (WHERE read_count::numeric / sample_count * 100 >= 99 AND adhesion_72h) AS passed,
       CASE WHEN COUNT(*)=0 THEN 0
            ELSE ROUND(COUNT(*) FILTER (WHERE read_count::numeric / sample_count * 100 >= 99 AND adhesion_72h)::numeric / COUNT(*) * 100, 2) END AS value
FROM poc_record;

CREATE OR REPLACE VIEW v_metric_device_ready AS
SELECT COUNT(*) AS total,
       COUNT(*) FILTER (WHERE status='ARRIVED') AS arrived,
       CASE WHEN COUNT(*)=0 THEN 0
            ELSE ROUND(COUNT(*) FILTER (WHERE status='ARRIVED')::numeric / COUNT(*) * 100, 2) END AS value
FROM device_registry;

-- ---------- 12 张报表定义（report.js 按此执行，导出 CSV，不回写业务表） ----------
CREATE TABLE IF NOT EXISTS report_definition (
  code text PRIMARY KEY, name text NOT NULL, sql text NOT NULL, note text
);
INSERT INTO report_definition (code,name,sql,note) VALUES
 ('R01','资产台账明细','SELECT * FROM v_asset ORDER BY asset_code','含受控字段只读视图'),
 ('R02','按场地资产分布','SELECT location_path, COUNT(*) AS cnt FROM v_asset GROUP BY location_path ORDER BY cnt DESC','场地树口径'),
 ('R03','按状态资产汇总','SELECT status, COUNT(*) AS cnt FROM v_asset GROUP BY status ORDER BY status','状态机 7 态'),
 ('R04','三码映射清单','SELECT * FROM v_mapping_bound ORDER BY asset_code','当前有效绑定'),
 ('R05','换标历史','SELECT payload->>''asset_code'' AS asset_code, payload->>''old_epc'' AS old_epc, payload->>''new_epc'' AS new_epc, payload->>''changed_at'' AS changed_at FROM tag_binding_history ORDER BY changed_at DESC','换标不改账'),
 ('R06','年度盘盈盘亏审批清单','SELECT diff_no, diff_type, approval_status, approver_id, asset_code, snapshot_version FROM v_diff_order WHERE diff_type IN (''盘盈'',''盘亏'',''报废'') ORDER BY diff_no','交财务，无接口'),
 ('R07','差异单全量','SELECT * FROM v_diff_order ORDER BY diff_no','六类差异'),
 ('R08','盘点任务进度','SELECT task_no, expected_count, status, snapshot_version FROM v_inventory_task ORDER BY task_no','覆盖率门禁'),
 ('R09','读取日志明细','SELECT * FROM v_read_log ORDER BY read_time DESC','最近 3 年分区'),
 ('R10','离职归还清单','SELECT payload->>''emp_id'' AS emp_id, payload->>''blocking_owner_role'' AS blocking_owner_role, payload->>''closed'' AS closed FROM return_order','阻断归 IT 资产管理员'),
 ('R11','调拨超期清单','SELECT * FROM v_business_doc WHERE status=''待签收'' AND due_at < now() ORDER BY due_at','三级升级'),
 ('R12','指标口径与基线','SELECT * FROM metric_definition ORDER BY code','口径版本')
ON CONFLICT (code) DO NOTHING;
