/* =============================================================================
 * 报表导出（I3）· 12 张报表 / 清单
 * 只读视图取数 → CSV（Excel/PDF 由财务侧自行转换，系统不给财务开接口）
 * 看板三层：日常运营 / 盘点过程 / 年度结果；均带生成时间与口径版本水印。
 * ============================================================================= */
'use strict';
const fs = require('fs');
const path = require('path');

const OUT = path.resolve(__dirname, '../reports');

function csvCell(v) {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function toCsv(rows) {
  if (!rows.length) return '\ufeff（无数据）\n';
  const cols = Object.keys(rows[0]);
  const head = cols.join(',');
  const body = rows.map(r => cols.map(c => csvCell(r[c])).join(',')).join('\r\n');
  // 水印：口径版本 + 生成时间，避免把过期报表当最新结果
  return '\ufeff' + head + '\r\n' + body + '\r\n' + '# generated_at=' + new Date().toISOString() + ' scope=v0.3指标口径 baseline_year\r\n';
}

async function list(store) {
  return store.query('SELECT code,name,note FROM report_definition ORDER BY code');
}

async function exportReport(store, code, actor) {
  const def = await store.query('SELECT code,name,sql FROM report_definition WHERE code=$1', [String(code || '').toUpperCase()]);
  if (!def.length) return { status: 404, data: { error: true, message: '报表不存在：' + code } };
  let rows;
  try { rows = await store.query(def[0].sql); }
  catch (e) { return { status: 500, data: { error: true, message: '报表取数失败：' + e.message } }; }
  if (!fs.existsSync(OUT)) fs.mkdirSync(OUT, { recursive: true });
  const file = def[0].code + '-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '') + '.csv';
  const full = path.join(OUT, file);
  fs.writeFileSync(full, toCsv(rows), 'utf8');
  await store.run('INSERT INTO report_export (report_code,file_name,row_count,generated_by) VALUES ($1,$2,$3,$4)',
    [def[0].code, file, rows.length, actor || 'SYSTEM']);
  return { status: 200, data: { code: def[0].code, name: def[0].name, file: full, rowCount: rows.length, generatedAt: new Date().toISOString() } };
}

async function dashboard(store) {
  const views = {
    coverage: 'v_metric_coverage', readability: 'v_metric_readability',
    returnClose: 'v_metric_return_close', matchRate: 'v_metric_match_rate',
    idleRate: 'v_metric_idle_rate', poc: 'v_metric_poc', deviceReady: 'v_metric_device_ready'
  };
  const out = {};
  for (const k of Object.keys(views)) {
    try { const r = await store.query('SELECT * FROM "' + views[k] + '"'); out[k] = r[0] || null; }
    catch (e) { out[k] = { error: e.message }; }
  }
  const defs = await store.query('SELECT code,name,assess_baseline,source_view FROM metric_definition ORDER BY code');
  return { daily: { idleRate: out.idleRate, returnClose: out.returnClose }, inventory: { coverage: out.coverage, readability: out.readability, poc: out.poc }, annual: { matchRate: out.matchRate }, baselineAssessed: defs.filter(d => d.assess_baseline).map(d => d.code), definitions: defs, generatedAt: new Date().toISOString() };
}

module.exports = { OUT, toCsv, list, exportReport, dashboard };
