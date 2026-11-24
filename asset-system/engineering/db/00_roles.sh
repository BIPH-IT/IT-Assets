#!/bin/sh
# =============================================================================
# PostgreSQL 首次初始化：创建只读报表角色，密码由环境变量注入（绝不硬编码）
# 由 docker-entrypoint-initdb.d 自动执行，仅在数据卷为空时运行一次。
# asset_app 由 POSTGRES_USER 创建，密码取 POSTGRES_PASSWORD；此处只补 asset_reader。
# =============================================================================
set -eu

: "${POSTGRES_DB:?POSTGRES_DB 未设置}"
: "${POSTGRES_USER:?POSTGRES_USER 未设置}"
: "${PG_READER_PASSWORD:?PG_READER_PASSWORD 未设置}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<SQL
DO \$\$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'asset_reader') THEN
    CREATE ROLE asset_reader LOGIN PASSWORD '$PG_READER_PASSWORD';
  END IF;
END
\$\$;
SQL

echo "[init] asset_reader 角色已就绪"
