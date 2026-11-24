-- =============================================================================
-- 生产数据库账号与列级权限（I1，仅真实 PostgreSQL 执行；PGlite 单机不执行）
-- 目的：应用账号即使被直连使用，也无法改五受控字段 / 只追加表。
-- =============================================================================
SET search_path TO asset, public;

-- 只读报表账号（看板、财务导出）
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'asset_reader') THEN
    CREATE ROLE asset_reader LOGIN PASSWORD 'CHANGE_ME_ON_DEPLOY';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'asset_app') THEN
    CREATE ROLE asset_app LOGIN PASSWORD 'CHANGE_ME_ON_DEPLOY';
  END IF;
END $$;

GRANT USAGE ON SCHEMA asset TO asset_reader, asset_app;
GRANT SELECT ON ALL TABLES IN SCHEMA asset TO asset_reader;

-- 应用账号：全部表可读；业务表可写；只追加表只给 INSERT
GRANT SELECT ON ALL TABLES IN SCHEMA asset TO asset_app;
GRANT INSERT, UPDATE, DELETE ON
  asset, asset_tag_mapping, location, employee_ref, difference_order, business_doc,
  inventory_task, inventory_plan, physical_count_record, return_order, epc_blacklist,
  system_state, app_user, auth_audit, device_registry, poc_record, upload_receipt,
  pda_photo, schedule_log, dead_letter, report_export, parallel_diff,
  migration_batch, custodian_assignment, location_tree_batch, hr_sync_log,
  ad_account
TO asset_app;
-- v0.5：AD 变更事件 / 同步批次 / 配置变更日志只追加，仅授予 INSERT
GRANT INSERT ON tag_binding_history, audit_log, metric_snapshot, read_log, hr_event, itsm_event,
  ad_change_event, ad_sync_log, config_change_log TO asset_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA asset TO asset_app;

-- 列级：应用账号的 UPDATE 不授予 payload 之外的生成列（生成列本身不可写）
-- 五受控字段在 payload 内，由 asset_guard 触发器 + SET LOCAL app.service 双重控制：
--   运维直连执行 UPDATE asset SET payload = ... 时 app.service 为空 → 触发器拒绝。
REVOKE UPDATE ON asset FROM PUBLIC;

-- 视图只读
GRANT SELECT ON v_asset, v_mapping_bound, v_read_log, v_diff_order, v_business_doc,
  v_inventory_task, v_count_record, v_metric_coverage, v_metric_readability,
  v_metric_return_close, v_metric_match_rate, v_metric_diff_close, v_metric_loss_rate,
  v_metric_transfer_late, v_metric_idle_rate, v_metric_retag_rate,
  v_metric_idempotent, v_metric_poc, v_metric_device_ready,
  v_ad_sync_lag, v_ad_account_coverage
TO asset_reader, asset_app;

COMMENT ON FUNCTION asset_guard() IS '五受控字段禁止绕过单据/映射服务直连修改；应用事务必须 SET LOCAL app.service = state-machine';
COMMENT ON FUNCTION append_only_guard() IS '只追加表（含 v0.5 AD 事件/同步/配置变更日志）禁止 UPDATE 与 DELETE';
COMMENT ON TABLE read_log IS '只追加、按月分区、保留 ≥3 年；历史分区只读归档';
COMMENT ON TABLE app_user IS 'v0.5：AD 账号 password_hash 恒为 AD_BIND_ONLY$；protected=true 的引导超管不可被 AD 供给覆盖';
COMMENT ON TABLE config_change_log IS '超级管理员配置变更留痕；密钥字段脱敏，只追加';
