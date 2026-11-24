/* =============================================================================
 * 真实 REST 端到端（需先启动 `node server.js --engine=pg --reset`）
 * 服务未启动时自动跳过，保证 npm test 在 CI 里恒可运行。
 * ============================================================================= */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const B = 'http://127.0.0.1:8765';

async function call(method, path, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const r = await fetch(B + path, { method, headers, body: method === 'GET' ? undefined : JSON.stringify(body || {}) });
  return { status: r.status, data: await r.json().catch(() => ({})), engine: r.headers.get('X-Engine') };
}
async function up() {
  try { const r = await call('GET', '/api/health'); return r.status === 200 && r.data.engine === 'pg'; }
  catch (e) { return false; }
}

let admin, finance, cto;
test('服务可达且为 PG 引擎', async (t) => {
  if (!(await up())) return t.skip('未启动 PG 引擎服务，跳过 REST 端到端');
  const h = await call('GET', '/api/health');
  assert.equal(h.data.pdaQty, 2);
  const no = await call('GET', '/api/assets?size=1');
  assert.equal(no.status, 401);
  const a = await call('POST', '/api/auth/login', { emp_id: 'EMP0001', password: 'Asset@2026' });
  const f = await call('POST', '/api/auth/login', { emp_id: 'EMP0003', password: 'Asset@2026' });
  const c = await call('POST', '/api/auth/login', { emp_id: 'EMP0002', password: 'Asset@2026' });
  assert.equal(a.status, 200); admin = a.data.token; finance = f.data.token; cto = c.data.token;
});

test('受控字段 403 由领域层返回并触发审计，非 RBAC 提前拦截', async (t) => {
  if (!admin) return t.skip();
  const a = await call('GET', '/api/assets?size=1', null, admin);
  const g = await call('PUT', '/api/assets/' + a.data.rows[0].asset_code, { location_id: 9999 }, admin);
  assert.equal(g.status, 403);
  assert.match(g.data.message, /受控字段/);
});

test('财务审批人不得创建盘点计划；IT 主管可', async (t) => {
  if (!finance) return t.skip();
  const f = await call('POST', '/api/inventory/plans', { planNo: 'E2E-FORBID' }, finance);
  assert.equal(f.status, 403);
  const c = await call('POST', '/api/inventory/plans', { planNo: 'E2E-' + Date.now() }, cto);
  assert.equal(c.status, 200);
  assert.equal(c.data.coverage, 100);
});

test('年度盘点链路：任务包 → 回传 → 对账 → 财务审批', async (t) => {
  if (!admin) return t.skip();
  // 每次跑链路前重置干净态：重复上传同一任务会被幂等闸门正确拦截（409）
  await call('POST', '/api/admin/reset', {}, cto);
  const plan = await call('POST', '/api/inventory/plans', { planNo: 'E2E-CHAIN' }, cto);
  assert.equal(plan.status, 200);
  const ts = await call('GET', '/api/inventory/tasks', null, admin);
  assert.ok(ts.data.rows.length > 0);
  const no = ts.data.rows[0].task_no;
  const pkg = await call('GET', '/api/inventory/tasks/' + no + '/package', null, admin);
  assert.equal(Object.keys(pkg.data).filter(k => /gate|access|door/i.test(k)).length, 0);
  const sim = await call('POST', '/api/inventory/tasks/' + no + '/simulate', {}, admin);
  const up = await call('POST', '/api/inventory/tasks/' + no + '/upload', sim.data, admin);
  assert.equal(up.status, 200);
  const rc = await call('POST', '/api/inventory/tasks/' + no + '/reconcile', {}, admin);
  assert.equal(rc.status, 200);
  const df = await call('GET', '/api/diffs', null, admin);
  const fin = df.data.rows.find(x => x.approver_role === '财务审批人' && x.approval_status === 'PENDING');
  if (fin) {
    const ap = await call('POST', '/api/diffs/' + fin.diff_no + '/approve', { action: 'APPROVE', role: '财务审批人' }, finance);
    assert.equal(ap.status, 200);
    const again = await call('POST', '/api/diffs/' + fin.diff_no + '/approve', { action: 'APPROVE', role: '财务审批人' }, finance);
    assert.equal(again.status, 409);
  }
});

test('工程端点：I2 门槛、指标视图、调度、报表、集成状态与门禁检索', async (t) => {
  if (!admin) return t.skip();
  const gate = await call('GET', '/api/ops/i2-gate', null, admin);
  assert.equal(gate.data.pdaQty, 2);
  const metrics = await call('GET', '/api/ops/metrics/sql', null, admin);
  assert.equal(metrics.data.metrics.length, 12);
  const eng = await call('GET', '/api/ops/engineering/status', null, admin);
  assert.equal(eng.data.I1.status, 'DONE');
  const ac = await call('GET', '/api/integrations/access-control', null, admin);
  assert.equal(ac.data.count, 0);
  const st = await call('POST', '/api/selftest', {}, admin);
  assert.equal(st.data.passed, st.data.total);
});

test('PDA 校时与任务包校验（偏差 >5 分钟返回 423）', async (t) => {
  if (!admin) return t.skip();
  const time = await call('GET', '/api/ops/pda/time', null, admin);
  assert.equal(time.data.pda_qty, 2);
  const bad = await call('POST', '/api/ops/pda/package-check', {
    deviceId: 'PDA-01', packageId: 'P1', taskNo: 'T1', snapshotVersion: 'S1', items: [],
    clientTime: new Date(Date.now() - 10 * 60000).toISOString()
  }, admin);
  assert.equal(bad.status, 423);
});
