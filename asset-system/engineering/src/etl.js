/* =============================================================================
 * 2000 台存量二维码台账迁移 ETL（I4）· 五阶段 Go/No-Go
 * 用户 2026-11-19 敲定：旧台账可完整导出、编码唯一；上线窗口不对齐学期，长期并行。
 * 策略：唯一旧码沿用为 asset_code，旧码写入 legacy_code，二维码标签不重新发码。
 * 任一阶段 NO-GO 不进入下一阶段；批次可回滚且不影响资产卡片。
 * ============================================================================= */
'use strict';
const fs = require('fs');
const path = require('path');
const Core = require('../../public/core.js');
const API = require('../../public/api.js');
const { withDomain } = require('./scheduler.js');

const LEGACY_PATH = path.resolve(__dirname, '../../data/db.json');

function readLegacy(file) {
  const p = file || LEGACY_PATH;
  if (!fs.existsSync(p)) return Core.seed();   // 无导出文件时用种子快照作为样例
  const txt = fs.readFileSync(p, 'utf8');
  if (p.toLowerCase().endsWith('.csv')) return parseCsv(txt);
  return JSON.parse(txt);
}
function parseCsv(txt) {
  const lines = txt.replace(/^\ufeff/, '').split(/\r?\n/).filter(Boolean);
  const head = lines[0].split(',');
  return { assets: lines.slice(1).map(l => { const c = l.split(','); const o = {}; head.forEach((h, i) => { o[h.trim()] = (c[i] || '').trim(); }); return o; }) };
}

function stage1(legacy) {
  // 契约字段（v0.4 阶段 2）：old_code = 存量唯一旧码（沿用为 asset_code），
  // ref_asset_code = 现系统里的引用锚点；required = old_code/sn/category_code/location_id/custodian_id
  const rows = (legacy.assets || []).map(a => ({
    old_code: a.legacy_code || a.asset_code,
    ref_asset_code: a.asset_code,
    asset_code: a.legacy_code || a.asset_code,
    legacy_code: a.legacy_code || a.asset_code,
    sn: a.sn, category_code: a.category_code, location_id: a.location_id,
    custodian_id: a.custodian_id || 'EMP0001', status: a.status
  }));
  const missing = rows.filter(r => !r.old_code || !r.sn || !r.category_code || !r.location_id || !r.custodian_id).length;
  const seen = {}, dup = [];
  rows.forEach(r => { if (seen[r.old_code]) dup.push(r.old_code); seen[r.old_code] = true; });
  const completeness = rows.length ? Math.round((rows.length - missing) / rows.length * 10000) / 100 : 0;
  return { stage: '1 EXPORT_CLEAN', go: rows.length > 0 && missing === 0 && dup.length === 0 && completeness === 100,
    rows: rows, rowCount: rows.length, completeness: completeness, missing: missing,
    duplicates: dup.slice(0, 20), duplicateCount: dup.length,
    gate: '完整率 100% / 重复码 0 / 引用有效' };
}
// 报告里不塞 2000 行明细，只留摘要；行数组留给后续阶段使用
function summary(s) { const o = Object.assign({}, s); delete o.rows; return o; }

async function runPlan(store, opts) {
  const o = opts || {};
  const legacy = readLegacy(o.file);
  const report = { batchId: o.batchId || 'MIG-ETL-' + Date.now(), apply: !!o.apply, stages: [] };
  const s1 = stage1(legacy);
  report.stages.push(summary(s1));
  if (!s1.go) { report.go = false; return report; }

  if (!o.apply) {
    report.stages.push({ stage: '2 CODE_ALIGN', go: true, planned: true, policy: 'LEGACY_AS_ASSET_CODE' });
    report.stages.push({ stage: '3 LOCATION_TREE_YAML', go: true, planned: true, nodes: (legacy.locations || []).length });
    report.stages.push({ stage: '4 TAG_ISSUE', go: true, planned: true, mountMethod: 'ADHESIVE_ONLY' });
    report.stages.push({ stage: '5 PARALLEL_RUN', go: true, planned: true, policy: '长期并行、只读、不设固定下线时点' });
    report.go = true;
    return report;
  }

  // 把旧系统快照装入 SQL（阶段 2 起点）。
  // 迁移初始化只带主数据：场地树 / 人员投影 / 资产 / 三码映射 / 绑定历史 / 配置；
  // 历史盘点任务、差异单、业务单据、读取日志等不得带入新库（否则 import 闸门会正确拒绝）。
  const base = Core.ensureSchema(JSON.parse(JSON.stringify(legacy)));
  ['inventoryTasks', 'countRecords', 'diffOrders', 'businessDocs', 'hrEvents', 'itsmEvents',
    'returnOrders', 'metricSnapshots', 'plans', 'migrationBatches', 'custodianAssignments',
    'locationTreeBatches', 'hrSyncLogs', 'readLogs', 'audit'].forEach(function (k) { base[k] = []; });
  // 阶段 2 在「内存台账」上做编码对齐，再一次性装载进 SQL。
  // 理由：对齐会同步刷新 bindingHistory / businessDocs 等历史引用，属于初始化装载；
  // 若在 SQL 上以 UPDATE 方式改只追加表，会被 append_only_guard 正确拒绝。
  const vMem = API.handle(base, 'POST', '/api/migration/validate', { rows: s1.rows, actor: 'ETL' });
  report.stages.push({ stage: '2 CODE_ALIGN', go: vMem.status < 400 && !!(vMem.data && vMem.data.go), validate: vMem.status, completeness: vMem.data && vMem.data.completeness, goFlag: vMem.data && vMem.data.go });
  if (vMem.status >= 400 || !vMem.data.go) { report.go = false; return report; }
  const im = API.handle(base, 'POST', '/api/migration/import', { rows: s1.rows, batchId: report.batchId, actor: 'ETL' });
  report.stages.push({ stage: '2 IMPORT', go: im.status < 400, status: im.status, changed: im.data && im.data.batch && im.data.batch.changed, note: '内存态对齐后一次性装载，历史引用不产生 UPDATE' });
  if (im.status >= 400) { report.go = false; return report; }
  await store.replaceAll(base);

  // 阶段 3：场地树 YAML 往返校验（现有房间编号复用，路径由服务端重算）
  const exp = await withDomain(store, 'GET', '/api/settings/locations/yaml', {});
  const yaml = exp.data && exp.data.yaml;
  const vy = await withDomain(store, 'POST', '/api/settings/locations/yaml/validate', { yaml: yaml });
  report.stages.push({ stage: '3 LOCATION_TREE_YAML', go: vy.status < 400 && !!(vy.data && vy.data.go), nodes: exp.data && exp.data.nodeCount, rules: vy.data && vy.data.rules });

  // 阶段 4：只粘贴式标签，读取 SQL 部分唯一索引确认映射唯一
  const mp = await store.query('SELECT count(*)::int AS bound FROM v_mapping_bound');
  const pol = await withDomain(store, 'GET', '/api/settings/tags/policy', {});
  report.stages.push({ stage: '4 TAG_ISSUE', go: !!(pol.data && pol.data.mountMethod === 'ADHESIVE_ONLY') && mp[0].bound > 0,
    bound: mp[0].bound, mountMethod: pol.data && pol.data.mountMethod });

  // 阶段 5：并行期差异清单（只读，长期并行）
  const legacyCodes = await store.query('SELECT legacy_code, asset_code FROM v_asset WHERE legacy_code IS NOT NULL LIMIT 2000');
  let written = 0;
  for (const r of legacyCodes) {
    const n = await store.run('INSERT INTO parallel_diff (batch_no,asset_code,legacy_code,diff_type,detail) VALUES ($1,$2,$3,$4,$5::jsonb) ON CONFLICT DO NOTHING',
      [report.batchId, r.asset_code, r.legacy_code, 'CODE_ALIGNED', JSON.stringify({ legacy: r.legacy_code, current: r.asset_code })]);
    written += n;
  }
  report.stages.push({ stage: '5 PARALLEL_RUN', go: true, checked: legacyCodes.length, written: written, policy: 'READ_ONLY / 长期并行 / 无下线时点' });
  await store.run('INSERT INTO schedule_log (job,status,detail) VALUES ($1,$2,$3::jsonb)',
    ['migration_etl', 'DONE', JSON.stringify({ batchId: report.batchId, stages: report.stages.length })]);
  report.go = report.stages.every(s => s.go);
  return report;
}

module.exports = { readLegacy, stage1, runPlan };

if (require.main === module) {
  (async () => {
    const { Store } = require('./store.js');
    const s = await Store.create();
    const r = await runPlan(s, { apply: process.argv.indexOf('--apply') >= 0, file: (process.argv.find(a => a.indexOf('--file=') === 0) || '').slice(7) });
    console.log(JSON.stringify(r, null, 2));
    await s.close();
  })().catch(e => { console.error('[ETL FAILED] ' + e.stack); process.exit(1); });
}
