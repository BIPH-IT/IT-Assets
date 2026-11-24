/* =============================================================================
 * 领域层聚合键 → 关系表映射（I1）
 * 领域层 core.js / api.js 操作的是「db 对象 + 数组」，仓储层把它还原/持久化到 SQL。
 * 不改领域层、不重写状态机与写入白名单，这是 I1 的硬约束。
 *
 * 重要：主键必须按表明确声明，不能用全局字段候选顺序猜。
 * 反例（已修复）：readLogs 行里同时有 log_id 与 location_id，若按候选顺序取
 * location_id，同一场地的识读日志会互相覆盖并触发只追加表保护。
 * readLogs 用「内容哈希」作 pk：只追加 + 同内容幂等去重，且不依赖领域层自增 id。
 * ============================================================================= */
'use strict';
const crypto = require('crypto');

const HASH_FALLBACK = 'h_';
function contentHash(row) {
  return HASH_FALLBACK + crypto.createHash('sha256').update(JSON.stringify(row)).digest('hex').slice(0, 24);
}
function rowPk(row, def) {
  const f = def && def.pkField;
  if (f && row[f] !== undefined && row[f] !== null && row[f] !== '') return String(row[f]);
  return contentHash(row);
}

// table: SQL 表名；pkField: 业务主键（缺省用内容哈希）；appendOnly: 只允许 INSERT
const TABLES = {
  locations:             { table: 'location',               pkField: 'location_id' },
  employees:             { table: 'employee_ref',           pkField: 'emp_id' },
  assets:                { table: 'asset',                  pkField: 'asset_code', optimistic: true },
  mappings:              { table: 'asset_tag_mapping',      pkField: 'mapping_id' },
  bindingHistory:        { table: 'tag_binding_history',    pkField: 'history_id', appendOnly: true },
  blacklist:             { table: 'epc_blacklist',          pkField: 'epc' },
  // 只追加 + 幂等去重：内容哈希作 pk，不受领域层 log_id 自增与分区主键影响
  readLogs:              { table: 'read_log',               appendOnly: true, readTime: true },
  inventoryTasks:        { table: 'inventory_task',         pkField: 'task_no' },
  countRecords:          { table: 'physical_count_record',  pkField: 'record_id' },
  diffOrders:            { table: 'difference_order',       pkField: 'diff_no' },
  businessDocs:          { table: 'business_doc',           pkField: 'doc_no' },
  hrEvents:              { table: 'hr_event',               pkField: 'event_id', appendOnly: true },
  itsmEvents:            { table: 'itsm_event',             pkField: 'key', appendOnly: true },
  returnOrders:          { table: 'return_order',           pkField: 'key' },
  metricSnapshots:       { table: 'metric_snapshot',        pkField: 'snapshot_id', appendOnly: true },
  audit:                 { table: 'audit_log',              pkField: 'id', appendOnly: true },
  plans:                 { table: 'inventory_plan',         pkField: 'plan_no' },
  migrationBatches:      { table: 'migration_batch',        pkField: 'batch_id' },
  custodianAssignments:  { table: 'custodian_assignment',   pkField: 'assignment_id', appendOnly: true },
  locationTreeBatches:   { table: 'location_tree_batch',    pkField: 'batch_id' },
  hrSyncLogs:            { table: 'hr_sync_log',            pkField: 'sync_id', appendOnly: true },
  // v0.5：AD 域控实时同步 + 默认配置中心
  adAccounts:            { table: 'ad_account',             pkField: 'emp_id' },
  adChangeEvents:        { table: 'ad_change_event',        pkField: 'event_id', appendOnly: true },
  adSyncLogs:            { table: 'ad_sync_log',            pkField: 'sync_id', appendOnly: true },
  configChangeLog:       { table: 'config_change_log',      pkField: 'change_id', appendOnly: true }
};

const SINGLETONS = { meta: 'meta', settings: 'settings', adDirState: 'ad_dir_state' };

module.exports = { TABLES, SINGLETONS, rowPk, contentHash };
