#!/usr/bin/env bash
# =============================================================================
# 资产管理系统 · Docker 一键脚本（在 engineering/ 下执行）
#
#   ./scripts/docker.sh build      仅构建镜像
#   ./scripts/docker.sh dev        开发模式：HTTP，宿主机 8080（无需证书）
#   ./scripts/docker.sh prod       生产模式：TLS 80/443，严格校验口令与证书
#   ./scripts/docker.sh up         仅启动 db + app（不含 Nginx）
#   ./scripts/docker.sh down       停止容器（保留数据卷）
#   ./scripts/docker.sh restart    重启容器
#   ./scripts/docker.sh logs [svc] 查看日志
#   ./scripts/docker.sh health     探测 /api/health（HTTP 与 HTTPS 都试）
#   ./scripts/docker.sh init-db    演示专用：装载 2000 台种子数据（会清库）
#   ./scripts/docker.sh etl        运行五阶段迁移 ETL（只出报告，不写库）
#   ./scripts/docker.sh shell      进入 app 容器
#   ./scripts/docker.sh clean      停止并删除数据库卷（不可逆）
# =============================================================================
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE/.."

ACTION="${1:-help}"
if [ "$#" -gt 0 ]; then shift; fi

PROFILE_ARGS=()
case "$ACTION" in
  dev)  PROFILE_ARGS=(--profile dev) ;;
  prod) PROFILE_ARGS=(--profile prod) ;;
esac

compose() { docker compose "${PROFILE_ARGS[@]}" "$@"; }

need_env() {
  if [ ! -f .env ]; then
    cp .env.dev.example .env
    echo "[docker] 未发现 .env，已从 .env.dev.example 生成开发配置。"
    echo "[docker] 生产部署请改用 .env.docker.example 并替换全部 CHANGE_ME。"
  fi
}

check_prod() {
  if grep -q '^ASSET_ENV_MODE=DEV' .env; then
    echo "[docker] 拒绝启动：当前 .env 为开发模式，生产必须使用 .env.docker.example" >&2
    exit 1
  fi
  local bad=0 k v
  for k in PG_PASSWORD PG_READER_PASSWORD AUTH_SECRET SUPER_ADMIN_PASSWORD AD_SECRET_KEY; do
    v="$(sed -n "s/^${k}=//p" .env | head -1)"
    if [ -z "$v" ] || [[ "$v" == CHANGE_ME* ]]; then
      echo "[docker] 生产必须在 .env 设置 $k（不能是 CHANGE_ME 占位）" >&2
      bad=1
    fi
  done
  [ "$bad" -eq 0 ] || exit 1
  if [ ! -f certs/fullchain.pem ] || [ ! -f certs/privkey.pem ]; then
    echo "[docker] 缺少 TLS 证书 certs/fullchain.pem / certs/privkey.pem" >&2
    echo "[docker] 测试可用 ./scripts/gen-certs.sh 生成自签证书；生产请放 CA 签发证书。" >&2
    exit 1
  fi
}

prepare_dirs() {
  # 容器内以非 root 的 asset 用户写报表，宿主机目录需可写
  mkdir -p reports data/photos backups certs
  chmod -R a+rwX reports data/photos backups 2>/dev/null || true
}

# compose 对 ${VAR:?} 的校验在 down/logs 时同样生效，故统一先确保 .env 存在
[ "$ACTION" = "help" ] || need_env

case "$ACTION" in
  build)
    need_env
    docker compose build
    ;;
  dev|prod)
    need_env
    [ "$ACTION" = "prod" ] && check_prod
    prepare_dirs
    compose up -d --build
    echo "[docker] 已启动（$ACTION）。执行 ./scripts/docker.sh health 检查服务。"
    ;;
  up)
    need_env
    prepare_dirs
    compose up -d
    ;;
  down)
    compose down
    ;;
  restart)
    compose restart
    ;;
  logs)
    need_env
    if [ "$#" -gt 0 ]; then compose logs -f "$@"; else compose logs -f; fi
    ;;
  health)
    need_env
    HTTP_PORT="$(sed -n 's/^HTTP_PORT=//p' .env | head -1)"; HTTP_PORT="${HTTP_PORT:-8080}"
    for URL in "http://127.0.0.1:${HTTP_PORT}/api/health" "https://127.0.0.1/api/health"; do
      if curl -ksS --max-time 5 "$URL" >/dev/null 2>&1; then
        echo "[docker] OK: $URL"
        curl -ksS --max-time 5 "$URL"
        exit 0
      fi
    done
    echo "[docker] 健康检查失败：HTTP/HTTPS 均无响应" >&2
    exit 1
    ;;
  init-db)
    need_env
    echo "[docker] 警告：仅演示环境使用，会清空当前业务数据并装载 2000 台种子数据。"
    read -r -p "输入 YES 确认继续：" ans
    [ "$ans" = "YES" ] || exit 1
    compose exec app node server.js --engine=pg --reset
    ;;
  etl)
    need_env
    compose exec app node engineering/src/etl.js
    ;;
  shell)
    need_env
    compose exec app sh
    ;;
  clean)
    need_env
    echo "[docker] 将停止容器并删除数据库卷 pgdata，数据不可恢复。"
    read -r -p "输入 YES 确认继续：" ans
    [ "$ans" = "YES" ] || exit 1
    compose down -v
    ;;
  help|*)
    cat <<'EOF'
用法：./scripts/docker.sh <命令>

  build      仅构建镜像
  dev        开发模式（HTTP，宿主机 8080，无需证书）
  prod       生产模式（TLS 80/443，强制校验口令与证书）
  up         仅启动 db + app（不含 Nginx）
  down       停止容器，保留数据卷
  restart    重启容器
  logs [svc] 查看日志
  health     探测 /api/health
  init-db    演示专用：装载 2000 台种子数据（会清库）
  etl        运行迁移 ETL（只出报告）
  shell      进入 app 容器
  clean      停止并删除数据库卷（不可逆）
EOF
    ;;
esac
