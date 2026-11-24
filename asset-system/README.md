# 资产管理系统 · 可运行系统（原型 + 工程化双引擎）

> 对应设计文档：`资产管理系统_设计方案_v0.1.md` ~ `资产管理系统_详细设计_v0.5.md`；工程交付见 `../资产管理系统_I1-I4工程化交付说明_v2.0.md`
> 把 v0.1–v0.4 的业务约束真正写成代码，可直接运行、可点、可跑验收用例。
> **原型模式零第三方依赖**（Node.js ≥ 18）；工程化模式需 `npm install`（Node.js ≥ 22.5）。
> **修订 2026-11-19（第 1 次）**：3 项 P0 已敲定并落地——新增「系统配置」「存量台账迁移」两个视图，自检 12/12。
> **修订 2026-11-19（第 2 次）**：剩余 8 项待确认全部敲定并落地——新增「场地树 YAML」视图、HR 双模式、标签仅粘贴策略、ITSM 无 CI 库、长期并行与 I2 门槛，自检 **17/17**，待确认归零。
> **修订 2026-11-19（第 3 次，I1–I4 工程化）**：PDA 数量敲定 **2 台**；新增 PostgreSQL 模式与 Unit of Work 事务、RBAC/登录、PDA 离线库与 POC 门槛、6 个调度作业、12 项 SQL 指标视图、12 张报表、HR/ITSM 适配器与死信重放、五阶段 ETL、Docker/Nginx/备份/CI。领域层 `core.js`/`api.js` 业务规则**零改写**；`npm test` **42/42 通过**。
> **修订 2026-11-20（第 4 次，v2.1 / v0.5）**：新增 **AD 域控账号实时同步**（NOTIFY / WEBHOOK / DELTA_POLL / FULL_ONLY + 水位 + 全量对账）与**默认超级管理员**（`admin`、首登改密、34 项默认配置注册表），RBAC 由 6 → 7 角色、调度 6 → 8 作业、OpenAPI 41 → 55 路径；`npm test` **57/57**、`--selftest` **22/22**、REST 冒烟 **19/19**。详见本文第 6 节与 `../资产管理系统_详细设计_v0.5.md`。

---

## 1. 快速开始

```bash
cd asset-system
node server.js --reset          # 原型模式：生成 2000 台种子资产
# 浏览器打开 http://127.0.0.1:8765

# —— 工程化模式（真实 PostgreSQL 引擎 + 事务 + RBAC）——
npm install                     # 首次需要 PGlite / pg 依赖
node server.js --engine=pg --reset
# 登录：POST /api/auth/login { "emp_id":"EMP0001", "password":"Asset@2026" }
# 完整工程手册见 engineering/README.md
```

其他命令：

```bash
node server.js                   # 沿用 data/db.json 已有数据
node server.js --port 9000      # 换端口
node server.js --selftest       # 命令行跑 22 条验收用例，不启动服务
npm test                        # 59 条自动化测试（领域 UC + 工程化 UC + REST 端到端 + pg 驱动回归）
node engineering/src/store.js --init   # 独立执行 PG DDL，验证 82 表 / 19 视图 / 48 分区
node engineering/src/etl.js --apply    # 迁移五阶段 Go/No-Go（独立内存库）
npm run openapi:check           # 契约检查（41 路径，门禁 0）
```

工程化模式下前端会按顶栏角色自动登录对应账号；顶栏显示 `PG 引擎 · RBAC`。`DATABASE_URL` 存在时切到真实 PostgreSQL，否则用本地 PGlite（PG 16 方言，内存模式约 14 秒就绪）。

也可以**不启动后端**，直接双击 `public/index.html`：前端会自动降级为「本地预览模式」，把数据存在浏览器 localStorage，调用的仍是**同一份 `AssetAPI.handle` 领域逻辑**，功能完整，只是刷新浏览器后数据按本地存储保留、跨设备不共享。

启动后顶栏会显示当前模式：`REST 后端已连接` 或 `本地预览模式`。

---

## 2. 目录结构

```
asset-system/
├── server.js                 # 双引擎入口：--engine=json（默认）/ --engine=pg；RBAC + 事务 + /api/ops/*
├── package.json              # 工程化依赖（原型模式不需要）
├── public/
│   ├── core.js               # 领域层（UMD）：种子数据、编码、状态机、写入白名单、v3 配置（PDA=2）、YAML 编解码、指标取数
│   ├── api.js                # 接口层（UMD，纯函数）：全部 REST 路由处理器 + 22 条验收用例自检
│   ├── index.html            # 单页应用骨架
│   ├── app.js                # 11 个业务视图 + 事件委托 + 双模式适配 + 自动登录态
│   └── style.css             # 浅色主题样式，零外部资源
├── engineering/              # I1–I4 工程层（详见 engineering/README.md）
│   ├── db/                   # schema.sql / views.sql / grants.sql / pda_offline.sql
│   ├── src/                  # store / tablemap / auth / rbac / ops / scheduler / etl / report / adapters
│   ├── tests/                # uc.test.js / eng.test.js / e2e.test.js / ad.test.js / pgdriver.test.js（59 条）
│   ├── openapi.yaml / docker-compose.yml / Dockerfile / nginx.conf / .env.example
│   ├── scripts/              # backup / restore / cutover / check-openapi
│   └── reports/              # 测试日志、CSV 导出、验证结果
└── data/
    └── db.json               # 原型运行时数据（可删除后 --reset 重建）
```

**分层要点**：`api.js` 是纯函数 `handle(db, method, path, body) -> {status, data}`，不碰 IO。Node 后端和浏览器本地模式都调用它，因此两条路径的字段校验、状态机、幂等、审批回写逻辑**完全一致**，不会出现「原型能跑、后端另写一套」的偏差。生产化时把 `db` 换成数据库访问层即可。

---

## 3. 演示脚本（建议按这个顺序点一遍）

| # | 操作 | 应看到的结果 |
|---|---|---|
| 0a | 「系统配置」→ 修改盘点窗口、财务审批人（可设代理人）→ 保存 | 参数写入系统配置；之后新建的盘点计划、任务包 `expireAt`、差异单 `approver_id` 都带这组参数 |
| 0b | 「系统配置」→ 按场地类型批量指定教室管理员 | 生成「责任人变更单」，同步该场地现有资产的 `custodian_id`，来源从「IT 默认」变为「已指定」 |
| 0c | 「存量台账迁移」→ 生成示例台账 → 执行校验 → 导入 | 2000 条完整率 100%、重复 0 → **GO**；导入后 `asset_code` 沿用唯一旧码（如 `QR-000001`）、`legacy_code` 留痕、二维码标签不变 |
| 0d | 「系统配置」→ 实施参数面板：切换 HR 模式、登记 PDA 数量 / 到位状态、验证禁止打孔螺丝 | 8/8 已敲定；HR 按当前模式产出同步日志；SCREW 固定返回 422；三组标签适配表固定方式均为「仅背胶粘贴」 |
| 0e | 「场地树 YAML」→ 导出 → 改名 / 改房号 → 校验 → 导入 | 90 节点 **GO**；`room_code` 生效、`location_path` 由服务端重算；注入重复 ID / 删除被引用节点 → NO-GO；重复 `batchId` → 409 |
| 1 | 「盘点作业」→ 创建年度盘点计划 | 冻结快照、切分 56 个盘点单元、应盘约 1995 台（排除已处置资产）、覆盖率 100%，未达 100% 会禁止下发 |
| 2 | 任一单元 →「任务包」 | v0.4 第 4.1 节的下发包 JSON：不含金额/姓名/门禁字段，带 checksum、blacklistEpc、debounceWindowMs=3000 |
| 3 | 「模拟识读上传」或「批量模拟全部场地回传」 | 漏读、标签损坏、位置不符、串读邻室资产等现场异常；回传统计显示入账数、幂等拦截、3 秒去抖、黑名单过滤 |
| 4 | 单元「对账」 | 生成实盘记录（read / missing / position_diff / owner_diff）和六分类差异单，**asset 表零写入** |
| 5 | 「差异审批」→ 切换角色为「财务审批人」→ 通过 | 盘盈/盘亏回写台账一次；连点第二次返回 409；用「资产管理员」点财务类差异单会返回 403 |

其他可验证点：

- **写入白名单**：资产台账 → 任一条「详情」→「尝试直接改 location_id / status」→ 403 并写审计日志。
- **换标不改账**：标签管理 → 输入资产编码 → 执行换标 → 旧 EPC 入黑名单、绑定历史追加，卡片五字段不变。
- **UC-13 / UC-14**：盘点作业右下角「篡改 checksum」「PDA 时钟偏差 6 分钟」，服务端分别返回 422 / 423 并拒绝作业。
- **HR 幂等**：接口与自检 →「推送离职事件 ×3」，只生成 1 份归还清单。
- **门禁 UC-11**：「执行检索」→ 门禁相关表/字段/接口/定时任务 = 0。
- **P0#1 迁移门槛**：存量台账迁移页「注入重复码验证 No-Go」→ 校验结论变 NO-GO，导入按钮禁用；恢复后重新校验才放行。
- **P0#2 改派留痕**：系统配置页指定任一场地管理员 → 生成责任人变更单，资产的 `custodian_id` 由单据服务写入（卡片页仍无编辑入口）。
- **P0#3 审批权限**：把财务审批人改成其他人后，用原来的账号审批财务类差异单返回 403；切到指定人（或其代理人）才通过。顶栏「财务审批人」角色的操作人会自动跟随系统里指定的人选。
- **UC-18 标签仅粘贴**：系统配置 →「验证禁止打孔 / 螺丝」返回 422；三组适配表固定方式全部为仅背胶粘贴，策略本身不可修改。
- **UC-19 HR 双模式**：切换 READONLY_API / MIDDLE_TABLE 各模拟同步一次，接口页出现两种 `hr_sync_log`；第三种模式返回 422。
- **UC-20 ITSM 无 CI 库**：资产详情 `itsm_ci_id` 为空；工单事件携带 CI ID 会被忽略，跨系统主键恒为 `asset_code`。
- **UC-21 YAML 闸门**：场地树 YAML 页「注入重复 ID」「删除被引用节点」→ 校验 NO-GO、导入按钮禁用；「下载 .yaml」可导出带房间编号的场地树。
- **UC-22 就绪度与门禁**：系统配置显示 8/8 已敲定与 I2 门槛；接口页门禁检索恒为 0。
- **一键自检**：「接口与自检」→「运行全部用例」，在隔离数据集上跑 **22 条**用例（含 UC-15/16/17 与 UC-18~22），不污染主数据。

---

## 4. 接口速查

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/api/health` `/api/bootstrap` | 健康检查 / 全局统计与常量 |
| GET / PUT | `/api/assets` `/api/assets/{code}` | 台账查询与详情；PUT 含五受控字段返回 403 |
| GET / POST | `/api/docs` | 业务单据列表 / 发起入库·领用·调拨·归还·报修·报废 |
| POST | `/api/docs/{no}/sign` | 签收（由单据写入位置、责任人、状态） |
| GET / POST | `/api/tags` `/api/tags/replace` | 三码映射 / 换标（旧 EPC 入黑名单） |
| POST | `/api/inventory/plans` | 冻结快照、切分盘点单元、覆盖率硬校验 |
| GET | `/api/inventory/tasks` `/api/inventory/tasks/{no}/package` | 任务列表 / 下载任务包 |
| POST | `/api/inventory/tasks/{no}/simulate` `/upload` `/reconcile` | 模拟现场识读 / 回传（校验·去抖·幂等）/ 对账 |
| GET | `/api/inventory/records` `/api/diffs` | 实盘记录 / 差异单 |
| GET / POST | `/api/diffs/export` `/api/diffs/{no}/approve` | 财务审批清单导出 / 审批回写 |
| GET | `/api/metrics` `/api/reports` `/api/audit` | 指标自动取数 / 报表清单 / 审计日志 |
| POST | `/api/integrations/hr/events` `/api/integrations/itsm/events` | HR 单向事件 / ITSM 双向事件（均按 event_id 幂等） |
| GET | `/api/integrations/access-control` | 门禁检索，**恒为空**（门禁不对接） |
| GET / PUT | `/api/settings` `/api/settings/inventory` | 读取 / 保存年度盘点参数（窗口、审批人、代理人、抽盘比例、审批时限） |
| GET / POST | `/api/settings/locations` `/api/settings/locations/assign` | 场地责任人查询 / 按场地或按类型指定（生成责任人变更单） |
| GET | `/api/migration/template` `/api/migration/sample` `/api/migration/batches` | 迁移模板 / 存量台账导出样例 / 批次报告 |
| POST | `/api/migration/validate` `/api/migration/import` | 阶段 1 Go/No-Go 校验 / 阶段 2 编码对齐导入（batchId 幂等） |
| GET / PUT | `/api/settings/readiness` `/api/settings/integrations` | 8 项就绪度 / 集成与实施参数（HR 模式、设备到位） |
| GET / POST | `/api/settings/tags/policy` `/api/settings/tags/mount-check` | 粘贴式标签适配表 / 固定方式校验（仅 ADHESIVE_ONLY 放行） |
| POST | `/api/integrations/hr/sync` | 按当前模式模拟 HR 同步（batchNo 幂等） |
| GET | `/api/settings/locations/yaml` `/api/settings/locations/yaml/batches` | 场地树 YAML 导出 / 导入批次报告 |
| POST | `/api/settings/locations/yaml/validate` `/api/settings/locations/yaml/import` | Go/No-Go 校验 / 幂等导入（路径重算、责任人变更单） |
| POST | `/api/selftest` `/api/admin/reset` | 验收自检（22 条） / 重置数据 |
| POST / GET | `/api/auth/login` `/api/auth/me` | 统一登录（HMAC token） / 当前会话（仅工程化模式） |
| GET / PUT | `/api/ops/devices` `/api/ops/i2-gate` `/api/ops/poc` | 设备到位登记（PDA 2 台）/ I2 门槛 / 粘贴式标签 POC |
| GET / POST | `/api/ops/pda/time` `/api/ops/pda/package-check` | PDA 校时 / 任务包 checksum 与时钟校验 |
| GET / POST | `/api/ops/metrics/sql` `/api/ops/reports/{code}/export` `/api/ops/scheduler/run` | SQL 视图指标 / CSV 报表 / 手动调度 |
| POST | `/api/ops/integrations/hr/pull` `/api/ops/integrations/itsm/push` | HR 双模式拉数 / ITSM 事件适配（忽略 CI ID） |
| GET / POST | `/api/ops/dead-letters` `/api/ops/dead-letters/replay` `/api/ops/parallel/check` | 死信重放 / 并行期差异清单 |
| GET / POST | `/api/ops/migration/etl` `/api/ops/engineering/status` | 五阶段迁移（apply 控制写库）/ I1–I4 完成度 |

完整字段、幂等键、失败处理见 `../资产管理系统_开发实施说明_v1.0.md` 第四节、`../资产管理系统_I1-I4工程化交付说明_v2.0.md` 与 `engineering/openapi.yaml`。

---

## 5. 边界说明（原型 ≠ 生产系统）

已实现：业务规则、状态机、三码映射、盘点采集治理、差异审批闸门、指标自动取数、HR/ITSM 事件模拟、审计留痕、**22 条**核心验收用例；3 项 P0 的配置化能力（存量台账编码对齐迁移、场地管理员按场地/按类型指定、盘点窗口与财务审批人含代理人）；以及 8 项待确认的实施能力——标签仅粘贴策略与适配表、HR 只读 API / 中间表双模式、ITSM 无 CI 库（`asset_code` 主键）、场地树 YAML 导入导出与 Go/No-Go 闸门、离职归还阻断归 IT 资产管理员、长期并行与 I2 设备到位门槛、就绪度查询。

YAML 为零依赖子集实现（缩进映射 / 标量 / 对象数组 / 整行注释），**不支持锚点与多行块**；导入前一律走结构校验，不依赖解析器兜底。旧版本地缓存与 `data/db.json` 通过 `ensureSchema` 自动补齐到 **v3**（浏览器缓存键 `asset-system-db-v3`，并清空无 CI 库下的 `itsm_ci_id`）。

**I1–I4 工程化已补齐**：PostgreSQL 模式与 48 个月分区、Unit of Work 事务与 `version` 乐观锁、DB 侧受控字段与只追加表触发器、RBAC + 统一登录、PDA 端 SQLite 离线库与校时/checksum 校验、2 台 PDA 与 21 组 POC 的 I2 门槛、8 个调度作业、12 项指标 SQL 视图、12 张 CSV 报表、HR/ITSM 适配器与死信重放、五阶段迁移 ETL、Docker/Nginx/备份恢复/CI。详见 `../资产管理系统_I1-I4工程化交付说明_v2.0.md`。

**仍未实现（依赖真实环境）**：真实 RFID 读写器 SDK 与 PDA Android/Flutter App、HR/ITSM 真实系统联调（端点与测试账号未提供）、真实 PostgreSQL 服务器部署与 TLS/WAL 归档、现场照片 NAS 通道、报表 Excel/PDF 文件、统一身份认证对接。对应接口、契约与脚本均已就绪，待真实环境接入；本轮不伪造硬件或外部系统调用。

分层的意义在于：原型先把最容易被绕过的业务约束验证清楚，工程层只替换存储与编排，**不复制一遍状态机与写入白名单**。

---

## 6. v2.1 新增：AD 域控实时同步 + 默认超级管理员（2026-11-20）

详细设计见 `../资产管理系统_详细设计_v0.5.md`，交付说明见 `../资产管理系统_I1-I4工程化交付说明_v2.0.md` §十一。

### 6.1 快速开始

```bash
node server.js --engine=pg --reset      # PG 引擎 + RBAC
# 顶栏切到「超级管理员」→ 左侧「身份与默认配置」
# 引导账号：admin / Admin@2026（首登必须改密，受限令牌仅可改密与读配置）
```

### 6.2 新增接口

| 方法 | 端点 | 说明 |
|---|---|---|
| GET / PUT | `/api/settings/defaults` | 默认配置注册表（34 项 / 8 组，密钥掩码）；PUT 仅超级管理员，全量预校验 + 整批回滚 |
| GET / PUT | `/api/settings/ad` | AD 服务器与同步方式配置（密钥掩码）；PUT 仅超级管理员 |
| GET | `/api/settings/super-admin` `/api/settings/config-logs` | 引导账号状态 / 配置变更日志（只追加、脱敏） |
| POST | `/api/auth/change-password` | 首登强制改密；AD 账号禁止本地改密 |
| POST | `/api/integrations/ad/test` `/sync` `/events` | 连接探测 / 同步批次（batchNo 幂等）/ 实时变更推送（HMAC + 幂等 + 乱序丢弃） |
| GET | `/api/integrations/ad/status` `/accounts` | HWM / 延迟 / 降级原因 / 账号投影 |
| GET / POST | `/api/ops/integrations/ad/directory` `/status` `/pull` `/reconcile` | 影子目录（仅 MOCK）/ 工程侧状态 / 适配器拉数 + 账号供给 / 全量对账 |

`syncMode` 四选一：`NOTIFY`（默认，AD 变更通知控件，真·实时）/ `WEBHOOK`（HMAC-SHA256 + 5 分钟时间戳）/ `DELTA_POLL`（`uSNChanged` 水位）/ `FULL_ONLY`。另有 30s 水位追赶与每夜 02:30 全量对账作业，调度作业共 8 个。

### 6.3 边界与验证

AD 只写账号列、HR 只写组织列；绝不回写 AD、不同步 AD 密码（AD 账号 `password_hash=AD_BIND_ONLY$`，走 LDAP Bind）；删除/禁用仅软停用本地账号。真实 LDAP 需 `npm i ldapts`，本地用 `MOCK` 影子目录做端到端验证（连接探测会明确标注 `mock=true`）。

验证：`npm test` 59/59、`node server.js --selftest` 22/22、`npm run openapi:check` 55 路径、`npm run preview` 重生成单文件预览、`node engineering/scripts/smoke-v05.js` 19/19 REST 冒烟。

---

## 7. Docker 容器化部署（2026-11-24）

一键脚本与完整说明见 `engineering/DOCKER.md`。最小启动：

```bash
cd engineering
./scripts/docker.sh dev        # HTTP，宿主机 8080，无需证书
./scripts/docker.sh health
```

生产用 `./scripts/docker.sh prod`（TLS 80/443，启动前强制校验口令与证书）。镜像采用两阶段构建、非 root 运行、自带健康检查；`../.dockerignore` 将依赖、PGlite 缓存与运行时数据挡在镜像外。本轮修复了服务只监听回环地址、Nginx 限流指令位置非法、`COPY data` 指向被忽略目录、无证书时 443 无法启动等容器化硬伤。
