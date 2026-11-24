# Docker 容器化部署说明（v2.1）

适用范围：`asset-system/` 整个目录。`docker-compose.yml` 位于 `engineering/`，所有命令以此目录为工作目录。

## 1. 前置条件

- Docker Engine 24+ 与 Compose v2（`docker compose`，不是旧版 `docker-compose`）
- 端口：开发模式宿主机 `8080`；生产模式 `80` / `443`
- 生产 LDAPS 联调需构建时启用 `ldapts`（`.env` 中 `INSTALL_LDAP=1`）
- 生产 TLS 证书须为 CA 签发；自签证书仅用于测试

## 2. 三分钟启动（开发 / 内网演示）

```bash
cd asset-system/engineering
./scripts/docker.sh dev
./scripts/docker.sh health
```

浏览器打开 `http://localhost:8080`。首次拉起时数据库为空（只有表结构和视图），演示数据需显式执行：

```bash
./scripts/docker.sh init-db     # 会清库并装载 2000 台种子数据，仅演示用
```

开发配置由脚本在首次运行时从 `.env.dev.example` 复制为 `.env`，其中口令仅用于本地演示（`ASSET_ENV_MODE=DEV`、`AUTH_STRICT=0`），**禁止用于生产**。

## 3. 生产部署

```bash
cd asset-system/engineering
cp .env.docker.example .env
# 编辑 .env：替换全部 CHANGE_ME；口令不得含单引号；用 openssl rand -base64 32 生成随机密钥
./scripts/gen-certs.sh assets.example.edu.cn   # 仅测试自签；生产替换为 CA 证书
# 真实 LDAPS：在 .env 中设置 INSTALL_LDAP=1、AD_SYNC_MODE=NOTIFY、AD_MOCK_BIND=0
./scripts/docker.sh prod
./scripts/docker.sh health
```

`prod` 会强制校验：`ASSET_ENV_MODE` 不能是 `DEV`、5 项口令不能为 `CHANGE_ME` 占位、`certs/fullchain.pem` 与 `certs/privkey.pem` 必须存在。任一项不满足即拒绝启动，不会带着默认口令上线。

## 4. 文件清单

| 文件 | 作用 |
|---|---|
| `../.dockerignore` | 构建上下文排除 `node_modules/`、运行时 `data/`、PGlite 缓存、报表产物、测试、密钥 |
| `Dockerfile` | 两阶段构建；非 root 用户 `asset`；HEALTHCHECK；`INSTALL_LDAP` 可选装驱动 |
| `docker-compose.yml` | `db` + `app` + 两个互斥 Nginx profile（`dev` / `prod`） |
| `nginx-http.conf` | 开发模式：仅 HTTP，无需证书 |
| `nginx.conf` | 生产模式：80 跳 443、TLS 1.2/1.3、Webhook 签名头透传 |
| `db/00_roles.sh` | 首次初始化用环境变量创建 `asset_reader` 只读角色，不硬编码密码 |
| `scripts/docker.sh` | 一键入口：build/dev/prod/up/down/logs/health/init-db/etl/shell/clean |
| `scripts/gen-certs.sh` | 生成测试用自签证书 |
| `.env.dev.example` / `.env.docker.example` | 开发 / 生产环境变量样例 |

## 5. 关键环境变量

| 变量 | 说明 |
|---|---|
| `PG_PASSWORD` / `PG_READER_PASSWORD` | 应用账号与只读报表账号密码，首次初始化时写入 |
| `AUTH_SECRET` | 登录令牌 HMAC 密钥，≥32 字节 |
| `SUPER_ADMIN_PASSWORD` | 引导超管初始口令，首登强制改密；生产必须替换 |
| `AD_SECRET_KEY` | AD 绑定密码 / Webhook 密钥的 AES-256-GCM 主密钥，≥32 字节 |
| `AUTH_STRICT` | 生产必须为 `1`，禁用演示口令与引导口令直登 |
| `HOST` | 由 Compose 固定注入 `0.0.0.0`；本机直接运行时默认仍是 `127.0.0.1` |
| `AD_SYNC_MODE` / `AD_MOCK_BIND` | 生产 `NOTIFY` + `0`；本地联调可 `MOCK` + `1` |
| `INSTALL_LDAP` | 构建参数，`1` 时镜像内安装 `ldapts`；未装时适配器报 `LDAP_DRIVER_MISSING`，不伪造连接成功 |
| `HTTP_PORT` | 开发模式宿主机端口，默认 `8080` |

HR 双模式用 `HR_API_URL` / `HR_API_TOKEN` 或 `HR_MIDDLE_TABLE` 二选一；ITSM 恒以 `asset_code` 为跨系统主键。

## 6. 数据与持久化

- `pgdata` 命名卷保存 PostgreSQL 数据；`docker.sh down` 保留，`docker.sh clean` 才删除（不可逆）。
- `engineering/reports/` 挂载到容器同名目录，`backups/` 用于 `pg_dump` 产物，`data/photos/` 预留现场照片。
- 容器内应用以非 root 的 `asset` 用户运行，脚本会自动给这三个宿主机目录加写权限。
- 镜像启动命令**不带 `--reset`**：重启绝不重建种子数据；首次导入请用 ETL，演示才用 `init-db`。

## 7. 常用操作

```bash
./scripts/docker.sh logs app          # 跟踪应用日志
./scripts/docker.sh logs nginx-prod   # 跟踪生产 Nginx
./scripts/docker.sh restart           # 重启
./scripts/docker.sh etl               # 五阶段迁移 ETL（只出报告，不写库）
./scripts/docker.sh shell             # 进入应用容器
./scripts/docker.sh down              # 停止，保留数据
```

备份在 `db` 容器内执行 `scripts/backup.sh`（每日全备 + 30 天保留 + `read_log` 归档），恢复用 `scripts/restore.sh`。WAL 归档由 PostgreSQL 侧配置承担。

## 8. 本轮修复的容器化硬伤

1. 服务原只监听 `127.0.0.1`，跨容器访问必然 502；新增 `HOST` 环境变量，Compose 注入 `0.0.0.0`，本机运行仍保持回环默认。
2. `limit_req_zone` 原写在 `server{}` 内，`nginx -t` 会报指令位置非法；已移到 http 上下文（conf.d 文件顶层）。
3. 原 Dockerfile `COPY data ./data` 依赖被 `.gitignore` 排除的运行时目录，从干净仓库 clone 后构建直接失败；已删除并新增 `.dockerignore`。
4. 原 compose 只有 TLS Nginx，没有证书时无法启动；拆为 `dev`（HTTP）/ `prod`（TLS）两个互斥 profile。
5. 原 `grants.sql` 把 `asset_reader` 密码硬编码为 `CHANGE_ME_ON_DEPLOY`；改由 `00_roles.sh` 用环境变量注入。
6. 补充非 root 运行、HEALTHCHECK、启动前口令/证书强校验、`ldapts` 可选构建。

## 9. 故障排查

| 现象 | 处理 |
|---|---|
| 启动报 `relation "location" does not exist` | 已修复（pg 驱动 `exec` 未复用 acquire 连接 + Pool 缺 search_path 启动参数）。拉到最新代码后需 `./scripts/docker.sh dev\|prod` 重建 app 镜像；若旧卷结构不完整，演示环境可 `clean` 重建，生产请用迁移脚本补齐而非清库 |
| Nginx 502 | 查 `./scripts/docker.sh logs app`；确认 app 健康检查为 healthy、`HOST=0.0.0.0` 已注入 |
| `AUTH_SECRET` / `PG_PASSWORD` 未设置 | 脚本已自动生成开发 `.env`；生产请改用 `.env.docker.example` 并替换占位 |
| 登录 401 / 演示口令失效 | 生产 `AUTH_STRICT=1` 下引导与演示口令被禁用，首登须改密；AD 账号走 LDAP Bind |
| `LDAP_DRIVER_MISSING` | `.env` 设 `INSTALL_LDAP=1` 后重新 `./scripts/docker.sh build` |
| 报表写入权限不足 | 重跑 `./scripts/docker.sh dev|prod` 触发 `prepare_dirs`，或手动给 reports 目录写权限 |
| 证书不受信任 | 自签证书需手动信任；生产换 CA 证书并核对 `server_name` |

## 10. 边界与验证状态

未做真实 RFID SDK / PDA App、HR/ITSM 真实联调、真实 AD 域控 LDAPS 长连接、CA 证书部署与 WAL 归档。接口、契约与适配器已就绪，待真实环境接入。

本轮在**无 Docker 引擎的开发机**上完成：shell 语法检查、Compose 结构解析、Nginx 指令位置校验、Node 语法检查、59 条测试与 22 条领域自检、`HOST=0.0.0.0` 实测监听与健康探测。**真实镜像构建与容器编排需在装有 Docker 的机器上执行** `./scripts/docker.sh dev` 验证。
