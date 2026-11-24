#!/usr/bin/env bash
# 恢复演练 / 灾难恢复（I4）。恢复到独立库，绝不覆盖生产库。
set -euo pipefail
DUMP="${1:?用法: ./restore.sh <dump文件> [目标库名]}"
TARGET="${2:-assetdb_restore_$(date +%Y%m%d)}"
DB_URL_BASE="${DATABASE_URL_BASE:-postgres://asset_app:CHANGE_ME_ON_DEPLOY@localhost:5432/postgres}"

echo "[restore] 目标库：$TARGET（不覆盖生产库）"
psql "$DB_URL_BASE" -c "CREATE DATABASE $TARGET" || { echo "目标库已存在，请先确认"; exit 1; }
pg_restore --dbname="${DB_URL_BASE%/*}/$TARGET" --no-owner --no-privileges "$DUMP"
psql "${DB_URL_BASE%/*}/$TARGET" -c "SELECT count(*) AS assets FROM asset.asset"
psql "${DB_URL_BASE%/*}/$TARGET" -c "SELECT count(*) AS partitions FROM pg_tables WHERE schemaname='asset' AND tablename LIKE 'read_log_%'"
echo "[restore] 完成：请人工核对 asset 数量、分区数与最近一次 schedule_log"
