# 工程化层运行手册（I1–I4）

主交付说明见工作区根目录 `资产管理系统_I1-I4工程化交付说明_v2.0.md`。本文件只讲**怎么跑、怎么验**。

## 1. 两种引擎

| 引擎 | 启动 | 存储 | 鉴权 |
|---|---|---|---|
| 原型 | `node server.js --reset` | `data/db.json` | 无（角色下拉演示） |
| 工程化 | `node server.js --engine=pg --reset` | PGlite 内存 PostgreSQL 16 / 或 `DATABASE_URL` 指向真 PG | Bearer token + RBAC |

`--engine=pg` 时，服务启动会真实执行 `db/schema.sql`（82 表 / 48 个 read_log 月分区）与 `db/views.sql`（19 视图）。内存模式约 14 秒就绪；磁盘持久化用 `PG_DATA_DIR` 显式开启（较慢）。

## 2. 目录

```
engineering/
├── db/
│   ├── schema.sql          # PostgreSQL 15+ 模式：JSONB payload + 生成列 + 部分唯一索引 + 分区 + 触发器
│   ├── views.sql           # 12 项指标唯一取数视图 + 12 张报表定义
│   ├── grants.sql          # 生产账号与列级权限（仅真实 PG 执行）
│   └── pda_offline.sql     # PDA 端 SQLite 离线库（2 台各自一份）
├── src/
│   ├── tablemap.js         # 领域聚合键 → 关系表映射（主键按表明确声明）
│   ├── store.js            # PGlite/pg 双驱动 + Unit of Work + diff 提交 + 乐观锁
│   ├── auth.js / rbac.js   # HMAC token 登录 / 接口级权限矩阵
│   ├── ops.js              # /api/ops/* 工程端点
│   ├── scheduler.js        # 6 个定时作业，支持 --once
│   ├── etl.js              # 2000 台迁移五阶段 Go/No-Go
│   ├── report.js           # 12 张报表 CSV 导出
│   └── adapters/           # hr / itsm / pda 适配器（厂商 SDK 接口预留）
├── openapi.yaml            # 41 个路径，门禁路径 0
├── docker-compose.yml / Dockerfile / nginx.conf / .env.example
├── scripts/                # backup.sh / restore.sh / cutover.sh / check-openapi.js
├── .github/workflows/ci.yml
├── tests/                  # uc.test.js / eng.test.js / e2e.test.js
└── reports/                # 测试日志、导出 CSV、验证结果 JSON
```

## 3. 命令

```bash
npm install
node server.js --engine=pg --reset       # 启动工程化服务
npm test                                # 57 条自动化测试
node server.js --selftest               # 22 条领域验收用例
node engineering/src/store.js --init     # 独立执行 DDL + 种子写入
node engineering/src/scheduler.js --once
node engineering/src/etl.js --apply      # 迁移五阶段（独立内存库）
npm run openapi:check
```

## 4. 演示账号

| 工号 | 角色 | 密码 |
|---|---|---|
| `admin` | 超级管理员（v0.5 引导账号） | `SUPER_ADMIN_PASSWORD`（默认 `Admin@2026`，**首登强制改密**） |
| EMP0001 | 资产管理员 | `Asset@2026` |
| EMP0002 | IT 主管 | `Asset@2026` |
| EMP0003 | 财务审批人 | `Asset@2026` |
| EMP0004 | 盘点员 | `Asset@2026` |
| EMP0100 | 场地管理员 | `Asset@2026` |
| EMP0010 | 使用人 | `Asset@2026` |

生产必须设置 `AUTH_SECRET`（≥32 字节随机串）与 `AUTH_STRICT=1` 并改掉演示密码。前端按顶栏角色自动登录对应账号；正式令牌可写入浏览器 `localStorage.asset-token` 覆盖。

## 5. 关键端点速查

| 目的 | 端点 |
|---|---|
| 登录 | `POST /api/auth/login` |
| 工程总览 | `GET /api/ops/engineering/status` |
| I2 设备 / 门槛 / POC | `GET /api/ops/devices`、`GET /api/ops/i2-gate`、`POST /api/ops/poc` |
| PDA 校时 / 任务包校验 | `GET /api/ops/pda/time`、`POST /api/ops/pda/package-check` |
| 指标 / 报表 / 调度 | `GET /api/ops/metrics/sql`、`GET /api/ops/reports/{code}/export`、`POST /api/ops/scheduler/run` |
| 集成 / 死信 / 并行 | `POST /api/ops/integrations/hr/pull`、`/itsm/push`、`GET /api/ops/dead-letters`、`POST /api/ops/parallel/check` |
| 迁移 ETL | `POST /api/ops/migration/etl` （`apply:false` 只出报告，`apply:true` 才写库） |

## 6. 约束提醒

- 领域层 `public/core.js` / `public/api.js` 是业务规则唯一实现，工程层只做映射与编排，**不要复制状态机或写入白名单**。
- 一次 HTTP 写请求 = 一个事务；4xx 整事务回滚。
- `read_log` / 绑定历史 / 审计 / 指标快照只追加；迁移初始化用 TRUNCATE+INSERT，不对历史行做 UPDATE。
- 五受控字段靠 `asset_guard` 触发器 + 应用写入白名单双重保护；直连改表会被拒绝。
- 门禁不对接：无接口、无表字段、无定时任务、无事件 schema。

## 7. 边界

未做真实 RFID SDK / PDA App / HR·ITSM 真实联调 / 真实 PG 服务器部署 / TLS 证书与 WAL 归档 / 前端框架化。相关契约、脚本与适配器已就绪，待真实环境接入。

---

## 8. v0.5 增量（2026-11-20）：AD 域控实时同步 + 默认超级管理员

### 8.1 账号（7 个角色）

| emp_id | 角色 | 密码 | 说明 |
|---|---|---|---|
| `admin` | **超级管理员** | `SUPER_ADMIN_PASSWORD`（默认 `Admin@2026`） | `LOCAL_BOOTSTRAP` / `protected=true` / **首登强制改密**；改密后签发完整令牌 |
| EMP0001 ~ EMP0010 | 原 6 个角色 | `Asset@2026` | 不变 |
| AD 供给账号 | 由 `memberOf` 映射 | 无本地密码 | `password_hash=AD_BIND_ONLY$`，登录走 LDAP Bind |

首登流程：`POST /api/auth/login` → `setup=true` 受限令牌（仅可 `POST /api/auth/change-password`、`GET /api/settings/*`）→ 改密（≥10 位且含大小写/数字/符号）→ 完整令牌。`AUTH_STRICT=1` 时禁止引导密码与演示密码登录。

### 8.2 新增端点与模块

| 目的 | 端点 / 文件 |
|---|---|
| 默认配置注册表（34 项 / 8 组） | `GET/PUT /api/settings/defaults`（PUT 仅超管） |
| AD 服务器与同步方式 | `GET/PUT /api/settings/ad`、`GET /api/settings/super-admin`、`GET /api/settings/config-logs` |
| 实时事件 / 同步 / 状态 | `POST /api/integrations/ad/events`（Webhook 需 `X-AD-Signature` + `X-AD-Timestamp`）、`/sync`、`/test`、`GET /status`、`/accounts` |
| 工程运维 | `GET /api/ops/integrations/ad/directory`、`/status`、`POST /pull`、`/reconcile` |
| LDAP 适配器 | `src/adapters/ad.js`（`createTransport` / `pullDelta` / `fullReconcile` / `authenticate` / `signWebhook` / `verifyWebhook` / `provision`） |
| 认证与授权 | `src/auth.js`（引导/改密/AD Bind）、`src/rbac.js`（7 角色、`allow:false`、SETUP） |
| 调度 | `src/scheduler.js` 8 个作业（新增 `ad_delta_catchup` 30s、`ad_full_reconcile` 02:30；MOCK 跳过） |
| SQL | `db/schema.sql` 4 表 + `app_user` 5 列 + 只追加触发器 + 2 视图；`db/grants.sql` 同步 |
| 脚本 | `scripts/build-preview.js`（`npm run preview`）、`scripts/smoke-v05.js`（19 条 REST 冒烟） |
| 契约 | `openapi.yaml` 55 路径（新增 tag `identity`） |

### 8.3 环境变量（见 `.env.example`）

`SUPER_ADMIN_PASSWORD`、`AD_SECRET_KEY`、`AD_SYNC_MODE`、`AD_MOCK_BIND`、`AD_MOCK_PASSWORD`。生产另需 `npm i ldapts`（可选依赖），并把 `transport` 从 `MOCK` 切到 `LDAPS/636` + `tlsVerify=true` + 只读绑定账号。AD 配置由超管在界面填写，不写死在环境变量里。

### 8.4 约束补充

- AD 只写 `app_user` / `ad_account`；HR 组织字段（`employee_ref`）任何 AD 同步都不得改动。
- 绝不回写 AD、不同步 AD 密码；`allowAdProvisionSuperAdmin` 默认关闭，AD 组不得自动授予超管。
- `ad_change_event` / `ad_sync_log` / `config_change_log` 只追加（应用层 `appendOnly` + DB 触发器）；`config_change_log` 密钥脱敏。
- 超管只是配置域全权：不可变配置项与五受控字段仍由领域层拒绝。
- 门禁仍为零接口；`openapi.yaml` 与 `/api/integrations/access-control` 双重校验。

---

## 9. Docker 一键构建（2026-11-24）

详见 `DOCKER.md`。`./scripts/docker.sh dev` 起 HTTP 开发栈（8080），`./scripts/docker.sh prod` 起 TLS 生产栈（80/443，强校验口令与证书）。配套：两阶段 `Dockerfile`（非 root + HEALTHCHECK）、根 `.dockerignore`、`nginx-http.conf`、`db/00_roles.sh`（角色密码由环境变量注入）、`scripts/gen-certs.sh`。

本机无 Docker 引擎，已完成 shell/YAML/Nginx 指令位置静态校验、57/57 测试、22/22 自检与 `HOST=0.0.0.0` 实测；真实镜像构建需在带 Docker 的机器上执行。
