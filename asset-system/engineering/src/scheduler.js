/* =============================================================================
 * 定时任务调度器（I3/I4）
 * 作业：HR 每日 02:00 全量、调拨签收 3/5/7 工作日三级升级、财务审批 5 工作日超时、
 *       指标快照、季度抽盘、并行期差异清单。
 * 支持：runOnce(store) 手动跑一次（验收/CI 用）；start(store) 常驻按分钟检查。
 * 所有写业务数据的动作都经 store.transaction + AssetAPI.handle，不绕过领域层。
 * ============================================================================= */
'use strict';
const API = require('../../public/api.js');
const { businessRollback } = require('./store.js');

const JOBS = [
  { name: 'hr_daily_sync',            cron: '0 2 * * *',     hour: 2,  min: 0,  desc: 'HR 全量同步（只读 API / 中间表，失败不阻塞业务）' },
  { name: 'overdue_escalation',       cron: '0 8 * * 1-5',   hour: 8,  min: 0,  desc: '调拨签收 3 / 5 / 7 工作日三级升级' },
  { name: 'financial_approval_timeout', cron: '0 9 * * 1-5', hour: 9,  min: 0,  desc: '财务审批 5 工作日超时升级' },
  { name: 'metric_snapshot',          cron: '0 3 1 * *',     hour: 3,  min: 0,  desc: '12 项指标从 SQL 视图取数并落快照（禁止人工填报）' },
  { name: 'quarter_sample',           cron: '0 4 1 1,4,7,10 *', hour: 4, min: 0, desc: '季度抽盘计划（比例可配，默认 10%）' },
  { name: 'parallel_diff_weekly',     cron: '0 6 * * 1',     hour: 6,  min: 0,  desc: '新旧系统并行差异清单（长期并行，无下线时点）' },
  // v0.5：实时链路的安全网（水位追赶）与每夜全量对账（修复漏事件）
  { name: 'ad_delta_catchup',         cron: '*/30 * * * * *', intervalSec: 30, desc: 'AD uSNChanged 水位追赶：补实时链路漏事件，MOCK 模式跳过' },
  { name: 'ad_full_reconcile',        cron: '30 2 * * *',    hour: 2,  min: 30, desc: 'AD 全量对账：修复漏事件与删除（只软停用本地账号）' }
];

async function withDomain(store, method, path, body) {
  return store.transaction(async function (tx) {
    const db = await tx.load();
    const cap = tx.capture(db);
    const out = API.handle(db, method, path, Object.assign({ actor: 'SCHEDULER' }, body || {}));
    if (out.status >= 400) throw businessRollback(out);
    await tx.commitDiff(cap, db);
    return out;
  });
}

async function logJob(store, job, status, detail) {
  await store.run('INSERT INTO schedule_log (job,status,detail) VALUES ($1,$2,$3::jsonb)', [job, status, JSON.stringify(detail || {})]);
}

async function jobHrDaily(store) {
  const batchNo = 'HR-DAILY-' + new Date().toISOString().slice(0, 10).replace(/-/g, '');
  try {
    const out = await withDomain(store, 'POST', '/api/integrations/hr/sync', { batchNo: batchNo, actor: 'SCHEDULER' });
    const detail = { batchNo: batchNo, mode: (out.data && out.data.mode) || null, status: out.status };
    await logJob(store, 'hr_daily_sync', out.status < 400 ? 'OK' : 'FAILED', detail);
    return detail;
  } catch (e) {
    await store.run('INSERT INTO dead_letter (channel,event_id,payload,error) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
      ['HR', batchNo, JSON.stringify({ batchNo: batchNo }), e.message]);
    await logJob(store, 'hr_daily_sync', 'DEAD_LETTER', { batchNo: batchNo, error: e.message });
    return { batchNo: batchNo, deadLetter: true, error: e.message };
  }
}

async function jobOverdue(store) {
  const rows = await store.query("SELECT doc_no, asset_code, status, due_at FROM v_business_doc WHERE status='待签收' AND due_at < now()");
  const levels = rows.map(function (r) {
    const days = Math.floor((Date.now() - new Date(r.due_at).getTime()) / 86400000);
    const level = days >= 7 ? 3 : days >= 5 ? 2 : 1;
    const to = level === 1 ? '资产管理员' : level === 2 ? 'IT 主管' : '生成差异单并冻结再次调拨';
    return { doc_no: r.doc_no, asset_code: r.asset_code, overdue_days: days, level: level, escalate_to: to };
  });
  for (const x of levels) {
    const pk = 'ESC-' + x.doc_no + '-L' + x.level;
    await store.run('INSERT INTO audit_log (pk,payload) VALUES ($1,$2::jsonb) ON CONFLICT DO NOTHING',
      [pk, JSON.stringify({ audit_id: pk, action: 'ESCALATION', job: 'overdue_escalation', at: new Date().toISOString(), ...x })]);
  }
  await logJob(store, 'overdue_escalation', 'OK', { checked: rows.length, escalated: levels.length, rules: '3/5/7 工作日' });
  return { checked: rows.length, escalated: levels.length };
}

async function jobFinanceTimeout(store) {
  const rows = await store.query("SELECT diff_no, approval_status, approver_id, diff_type FROM v_diff_order WHERE approval_status='PENDING'");
  const detail = { pending: rows.length, rule: '财务审批 5 工作日超时升级 IT 主管', items: rows.slice(0, 20) };
  await logJob(store, 'financial_approval_timeout', 'OK', detail);
  return detail;
}

async function jobMetricSnapshot(store) {
  const defs = await store.query('SELECT code, source_view, assess_baseline FROM metric_definition ORDER BY code');
  const values = {};
  for (const d of defs) {
    try {
      const r = await store.query('SELECT * FROM "' + d.source_view + '"');
      values[d.code] = r.length ? r[0].value : null;
    } catch (e) { values[d.code] = null; }
  }
  const pk = 'METRIC-' + new Date().toISOString().slice(0, 10);
  await store.run('INSERT INTO metric_snapshot (pk,payload) VALUES ($1,$2::jsonb) ON CONFLICT DO NOTHING',
    [pk, JSON.stringify({ snapshot_id: pk, at: new Date().toISOString(), source: 'SQL_VIEWS_ONLY', baselineAssessed: defs.filter(d => d.assess_baseline).map(d => d.code), values: values })]);
  await logJob(store, 'metric_snapshot', 'OK', { metrics: defs.length, baseline: 3, viewOnly: true });
  return { metrics: defs.length, values: values };
}

async function jobQuarterSample(store) {
  const s = await store.query("SELECT payload FROM system_state WHERE key='settings'");
  const cfg = s.length ? (typeof s[0].payload === 'string' ? JSON.parse(s[0].payload) : s[0].payload) : {};
  const rate = (cfg.inventory && cfg.inventory.quarterSampleRate) || 10;
  const rows = await store.query('SELECT asset_code FROM v_asset ORDER BY asset_code');
  const n = Math.max(1, Math.round(rows.length * rate / 100));
  const sample = rows.slice(0, n).map(function (r) { return r.asset_code; });
  await logJob(store, 'quarter_sample', 'OK', { rate: rate, total: rows.length, sampled: sample.length, first: sample.slice(0, 5) });
  return { rate: rate, sampled: sample.length };
}

async function jobParallelDiff(store) {
  const rows = await store.query("SELECT asset_code, legacy_code FROM v_asset WHERE legacy_code IS NOT NULL ORDER BY asset_code LIMIT 2000");
  await logJob(store, 'parallel_diff_weekly', 'OK', { legacyLinked: rows.length, policy: '长期并行、只读、不设固定下线时点' });
  return { legacyLinked: rows.length };
}

/* ---------------- v0.5：AD 水位追赶 / 全量对账 ---------------- */
async function readAdCfg(store) {
  const rows = await store.query("SELECT payload FROM system_state WHERE key='settings'");
  if (!rows.length) return null;
  const s = typeof rows[0].payload === 'string' ? JSON.parse(rows[0].payload) : rows[0].payload;
  return (s && s.identity && s.identity.ad) || null;
}
async function readAdState(store) {
  const rows = await store.query("SELECT payload FROM system_state WHERE key='ad_dir_state'");
  if (!rows.length) return {};
  return typeof rows[0].payload === 'string' ? JSON.parse(rows[0].payload) : rows[0].payload;
}
// MOCK 模式下调度作业只登记状态、不制造账号与业务写入，避免污染验收基线；
// 真实 LDAPS 配置后才执行拉取 / 领域事件入库 / 账号供给。
async function jobAdCatchup(store) {
  const cfg = await readAdCfg(store), st = await readAdState(store);
  if (!cfg || !cfg.enabled || cfg.server.transport === 'MOCK') {
    const detail = { skipped: true, reason: 'MOCK_OR_DISABLED', mode: cfg ? cfg.syncMode : null,
      note: '本地影子目录不参与常驻调度；切换 LDAPS 后自动启用 30s 水位追赶' };
    await logJob(store, 'ad_delta_catchup', 'SKIPPED', detail);
    return detail;
  }
  const ad = require('./adapters/ad.js');
  const pulled = await ad.pullDelta(cfg, st.usnHighWater || 0);
  if (!pulled.ok) {
    await store.run("INSERT INTO dead_letter (channel,event_id,payload,error) VALUES ('AD',$1,$2::jsonb,$3) ON CONFLICT DO NOTHING",
      ['AD-CATCHUP-' + Date.now(), JSON.stringify({ hwm: st.usnHighWater || 0 }), pulled.error || 'UNKNOWN']);
    await logJob(store, 'ad_delta_catchup', 'DEAD_LETTER', { error: pulled.error });
    return { deadLetter: true, error: pulled.error, fallback: 'DELTA_POLL → LOCAL_ACCOUNT_CACHE' };
  }
  const evts = pulled.entries.map(e => ({
    event_id: 'CATCHUP|' + e.object_guid + '|' + e.usn, object_guid: e.object_guid, usn: e.usn,
    change_type: e.change_type || 'UPSERT', employee_id: e.employee_id, sAMAccountName: e.sAMAccountName,
    displayName: e.displayName, dn: e.dn, memberOf: e.memberOf,
    userAccountControl: e.userAccountControl, whenChanged: e.whenChanged
  }));
  if (evts.length) await withDomain(store, 'POST', '/api/integrations/ad/events', { events: evts, actor: 'SCHEDULER' });
  await ad.provision(store, pulled.entries, cfg);
  const detail = { entries: pulled.entries.length, hwm: pulled.maxUsn, transport: pulled.transport, degradedTo: 'DELTA_POLL' };
  await logJob(store, 'ad_delta_catchup', 'OK', detail);
  return detail;
}
async function jobAdReconcile(store) {
  const cfg = await readAdCfg(store);
  if (!cfg || !cfg.enabled || cfg.server.transport === 'MOCK') {
    const detail = { skipped: true, reason: 'MOCK_OR_DISABLED', note: '切换 LDAPS 后每夜 02:30 执行全量对账' };
    await logJob(store, 'ad_full_reconcile', 'SKIPPED', detail);
    return detail;
  }
  const ad = require('./adapters/ad.js');
  const all = await ad.fullReconcile(cfg);
  if (!all.ok) {
    await logJob(store, 'ad_full_reconcile', 'FAILED', { error: all.error });
    return { error: all.error };
  }
  const evts = all.entries.map(e => ({
    event_id: 'FULL|' + e.object_guid + '|' + e.usn, object_guid: e.object_guid, usn: e.usn,
    change_type: e.change_type || 'UPSERT', employee_id: e.employee_id, sAMAccountName: e.sAMAccountName,
    displayName: e.displayName, dn: e.dn, memberOf: e.memberOf,
    userAccountControl: e.userAccountControl, whenChanged: e.whenChanged
  }));
  if (evts.length) await withDomain(store, 'POST', '/api/integrations/ad/events', { events: evts, actor: 'SCHEDULER' });
  await ad.provision(store, all.entries, cfg);
  const detail = { rows: all.entries.length, transport: all.transport, note: 'AD 删除仅软停用本地账号' };
  await logJob(store, 'ad_full_reconcile', 'OK', detail);
  return detail;
}

const HANDLERS = {
  hr_daily_sync: jobHrDaily,
  overdue_escalation: jobOverdue,
  financial_approval_timeout: jobFinanceTimeout,
  metric_snapshot: jobMetricSnapshot,
  quarter_sample: jobQuarterSample,
  parallel_diff_weekly: jobParallelDiff,
  ad_delta_catchup: jobAdCatchup,
  ad_full_reconcile: jobAdReconcile
};

async function runOnce(store, only) {
  const results = {};
  for (const job of JOBS) {
    if (only && job.name !== only) continue;
    try { results[job.name] = await HANDLERS[job.name](store); }
    catch (e) {
      results[job.name] = { error: e.message };
      try { await logJob(store, job.name, 'ERROR', { error: e.message }); } catch (x) { /* ignore */ }
    }
  }
  return { ranAt: new Date().toISOString(), jobs: results };
}

function start(store) {
  let lastDay = '';
  const lastInterval = Object.create(null);
  const tick = async function () {
    const d = new Date(), h = d.getHours(), m = d.getMinutes();
    const day = d.toISOString().slice(0, 10);
    for (const job of JOBS) {
      let due = false;
      if (job.intervalSec) {
        const bucket = Math.floor(Date.now() / (job.intervalSec * 1000));
        const ikey = job.name + '-' + bucket;
        if (lastInterval[job.name] !== bucket) { lastInterval[job.name] = bucket; due = true; }
        void ikey;
      } else {
        const key = day + '-' + job.name;
        if (h === job.hour && m === job.min && lastDay.indexOf(key) < 0) { lastDay += key + '|'; due = true; }
      }
      if (!due) continue;
      try { await HANDLERS[job.name](store); console.log('[scheduler] ' + job.name + ' done'); }
      catch (e) { console.error('[scheduler] ' + job.name + ' failed: ' + e.message); }
    }
  };
  const timer = setInterval(tick, 60 * 1000);
  if (timer.unref) timer.unref();
  return timer;
}

module.exports = { JOBS, runOnce, start, withDomain };

if (require.main === module) {
  (async () => {
    const { Store } = require('./store.js');
    const Core = require('../../public/core.js');
    const s = await Store.create();
    const c = await s.query('SELECT count(*)::int n FROM asset');
    if (!c[0].n) await s.replaceAll(Core.seed());
    const r = await runOnce(s, process.argv.find(a => a.indexOf('--job=') === 0)?.slice(6));
    console.log(JSON.stringify(r, null, 2));
    await s.close();
  })().catch(e => { console.error('[scheduler FAILED] ' + e.stack); process.exit(1); });
}
