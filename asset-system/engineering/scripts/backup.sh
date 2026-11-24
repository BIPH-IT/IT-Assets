#!/usr/bin/env bash
# 每日全备 + 保留 30 天（I4 部署与备份）
# 用法：./backup.sh [输出目录]   —— 建议在 db 容器或装有 pg_dump 的跳板机执行
set -euo pipefail
OUT="${1:-./backups}"
STAMP="$(date +%Y%m%d_%H%M%S)"
mkdir -p "$OUT"

DB_URL="${DATABASE_URL:-postgres://asset_app:CHANGE_ME_ON_DEPLOY@localhost:5432/assetdb}"
pg_dump "$DB_URL" --format=custom --no-owner --no-privileges --file="$OUT/asset_${STAMP}.dump"
pg_dump "$DB_URL" --schema-only --file="$OUT/asset_schema_${STAMP}.sql"

# read_log 历史分区单独归档（保留 >=3 年，覆盖三个年度盘点周期）
pg_dump "$DB_URL" --format=custom --table='asset.read_log_*' --file="$OUT/readlog_archive_${STAMP}.dump" || true

find "$OUT" -name 'asset_*.dump' -mtime +30 -delete
find "$OUT" -name 'asset_schema_*.sql' -mtime +30 -delete
echo "[backup] ${STAMP} 完成；全备 30 天、read_log 归档 3 年，恢复演练每半年一次"

# WAL 归档由 PostgreSQL 配置承担（archive_mode=on, archive_command 指向 NAS），
# 本脚本只负责逻辑全备；两者都要保留。
