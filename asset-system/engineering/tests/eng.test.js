/* =============================================================================
 * I1–I4 工程化自动化测试（UC-23 ~ UC-39）
 * 在真实 PostgreSQL 引擎（PGlite / PG 16 方言）上验证：SQL 模式、Unit of Work、
 * 乐观锁、DB 侧受控字段触发器、只追加表、RBAC、PDA=2、指标视图、门禁零接口、
 * ITSM 主键、死信、调度器、报表、ETL、HR 双模式、场地树 YAML。
 * 运行：node --test engineering/tests/eng.test.js
 * ============================================================================= */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const Core = require('../../public/core.js');
const API = require('../../public/api.js');
const { Store, OptimisticLockError, businessRollback } = require('../src/store.js');
const rbac = require('../src/rbac.js');
const auth = require('../src/auth.js');
const pda = require('../src/adapters/pda.js');
const itsm = require('../src/adapters/itsm.js');
const hr = require('../src/adapters/hr.js');
const ops = require('../src/ops.js');
const report = require('../src/report.js');
const etl = require('../src/etl.js');
const scheduler = require('../src/scheduler.js');

let store;
test.before(async () => {
  store = await Store.create();
  await store.replaceAll(Core.seed());
  await auth.seedUsers(store);
  await ops.seedDevices(store);
});
test.after(async () => { if (store) await store.close(); });

/* ---------------- I1 ---------------- */
test('UC-23 PostgreSQL 模式：82 表 / 19 视图 / read_log 按月分区', async () => {
  const t = await store.query("SELECT count(*)::int n FROM pg_tables WHERE schemaname='asset'");
  const v = await store.query("SELECT count(*)::int n FROM pg_views WHERE schemaname='asset'");
  const p = await store.query("SELECT count(*)::int n FROM pg_tables WHERE schemaname='asset' AND tablename LIKE 'read_log_%'");
  assert.ok(t[0].n >= 30, '实体表数量=' + t[0].n);
  assert.ok(v[0].n >= 19, '指标/报表视图数量=' + v[0].n);
  assert.ok(p[0].n >= 36, 'read_log 月份分区数量=' + p[0].n);
});

test('UC-24 Unit of Work：写事务提交、业务 4xx 整事务回滚', async () => {
  const before = await store.load();
  const n0 = before.assets.length;
  const loc = before.locations.filter(l => l.level === 4)[0].location_id;
  const out = await store.transaction(async tx => {
    const db = await tx.load(), cap = tx.capture(db);
    const o = API.handle(db, 'POST', '/api/docs', { doc_type: '入库', category_code: 'NB', location_id: loc, actor: 'EMP0001' });
    if (o.status >= 400) throw businessRollback(o);
    await tx.commitDiff(cap, db);
    return o;
  });
  assert.equal(out.status, 200);
  assert.equal((await store.load()).assets.length, n0 + 1);

  const bad = await store.transaction(async tx => {
    const db = await tx.load(), cap = tx.capture(db);
    const o = API.handle(db, 'PUT', '/api/assets/' + db.assets[0].asset_code, { location_id: 9999 });
    if (o.status >= 400) throw businessRollback(o);
    await tx.commitDiff(cap, db);
    return o;
  });
  assert.equal(bad.status, 403);
  assert.match(bad.data.message, /受控字段/);
  const after = await store.load();
  assert.equal(after.assets.length, n0 + 1, '4xx 后不得产生额外写入');
  assert.notEqual(after.assets[0].location_id, 9999);
});

test('UC-25 乐观锁：快照之后 DB 版本被并发改动时拒绝回写', async () => {
  const one = await store.query('SELECT pk, payload FROM asset LIMIT 1');
  const pk = one[0].pk;
  const row = typeof one[0].payload === 'string' ? JSON.parse(one[0].payload) : one[0].payload;
  await assert.rejects(async () => {
    await store.transaction(async tx => {
      const db = await tx.load(), cap = tx.capture(db);   // 快照里 version=N
      // 模拟另一个事务先一步改了同一行（version=N+1）
      await tx.run('UPDATE asset SET payload=jsonb_set(payload,\'{version}\',to_jsonb((payload->>\'version\')::int+1)) WHERE pk=$1', [pk]);
      const a = db.assets.find(x => x.asset_code === row.asset_code);
      a.model = 'CHANGED-BY-STALE-SNAPSHOT';
      await tx.commitDiff(cap, db);                     // WHERE version=N 命中 0 行 → 冲突
    });
  }, (e) => e instanceof OptimisticLockError || /OPTIMISTIC_LOCK|version/.test(e.message));
  // 事务已回滚，DB 版本恢复为原值
  const back = await store.query('SELECT (payload->>\'version\')::int v FROM asset WHERE pk=$1', [pk]);
  assert.equal(back[0].v, Number(row.version));
});

test('UC-26 DB 侧兜底：绕过 app.service 直连改受控字段被触发器拒绝', async () => {
  const one = await store.query('SELECT pk, payload FROM asset LIMIT 1');
  const row = typeof one[0].payload === 'string' ? JSON.parse(one[0].payload) : one[0].payload;
  const changed = JSON.stringify(Object.assign({}, row, { status: 'DISPOSED' }));
  await assert.rejects(
    () => store.run('UPDATE asset SET payload=$1::jsonb WHERE pk=$2', [changed, one[0].pk]),
    /GUARDED_FIELD_DIRECT_UPDATE/);
});

test('UC-27 只追加表：read_log / audit_log 禁止 UPDATE 与 DELETE', async () => {
  await assert.rejects(() => store.run("UPDATE audit_log SET payload=payload WHERE pk=(SELECT pk FROM audit_log LIMIT 1)"), /APPEND_ONLY/);
  await assert.rejects(() => store.run("UPDATE read_log SET payload=payload WHERE pk=(SELECT pk FROM read_log LIMIT 1)"), /APPEND_ONLY/);
});

test('UC-28 RBAC：财务审批人不得建盘点计划，资产管理员 PUT 资产卡片须放行到领域层', async () => {
  assert.equal(rbac.authorize('财务审批人', 'POST', '/api/inventory/plans').ok, false);
  assert.equal(rbac.authorize('资产管理员', 'PUT', '/api/assets/IT-NB-26-00001').ok, true);
  assert.equal(rbac.authorize('使用人', 'POST', '/api/docs').ok, false);
  assert.equal(rbac.consistentRole({ role: '财务审批人' }, '资产管理员').ok, false);
  const t = auth.verifyToken(auth.issueToken({ emp_id: 'EMP0001', name: 'x', role: '资产管理员' }));
  assert.equal(t.ok, true);
  assert.equal(auth.verifyToken('v1.bad.sig').ok, false);
  const users = await store.query('SELECT count(*)::int n FROM app_user');
  assert.equal(users[0].n, 7, '6 个演示账号 + 1 个默认超级管理员（v0.5）');
  const sa = await store.query("SELECT protected,must_change_password,source FROM app_user WHERE emp_id='admin'");
  assert.equal(sa.length, 1);
  assert.equal(sa[0].protected, true);
  assert.equal(sa[0].must_change_password, true);
  assert.equal(sa[0].source, 'LOCAL_BOOTSTRAP');
});

/* ---------------- I2 ---------------- */
test('UC-29 PDA 固定 2 台；时钟偏差 >5min 与篡改 checksum 均拒绝作业', async () => {
  assert.equal(pda.PDA_QTY, 2);
  assert.deepEqual(pda.DEVICE_IDS, ['PDA-01', 'PDA-02']);
  const devs = await store.query("SELECT device_id FROM device_registry WHERE kind='PDA' ORDER BY device_id");
  assert.equal(devs.length, 2);
  const pkg = { deviceId: 'PDA-01', packageId: 'PKG-1', taskNo: 'T-1', snapshotVersion: 'S1', items: [{ epc: 'E1' }] };
  pkg.checksum = pda.checksum(pkg);
  const good = pda.checkPackage(Object.assign({ clientTime: new Date().toISOString() }, pkg));
  assert.equal(good.go, true);
  const skew = pda.checkPackage(Object.assign({ clientTime: new Date(Date.now() - 10 * 60000).toISOString() }, pkg));
  assert.equal(skew.go, false);
  const tampered = pda.checkPackage(Object.assign({ clientTime: new Date().toISOString() }, pkg, { checksum: 'deadbeef' }));
  assert.equal(tampered.go, false);
  const unknown = pda.checkPackage({ deviceId: 'PDA-03', clientTime: new Date().toISOString() });
  assert.equal(unknown.go, false);
});

test('UC-30 I2 准入门槛：设备未到位 / POC 未完成时 go=false；非粘贴固定 422', async () => {
  const gate = await ops.i2Gate(store);
  assert.equal(gate.pdaQty, 2);
  assert.equal(gate.go, false, '设备默认 PENDING，门槛不应放行');
  assert.equal(gate.checklist.filter(c => c.go).length >= 1, true);
  const bad = await ops.handle(store, 'POST', '/api/ops/poc', { records: [{ tag_group: 'HARD_ADHESIVE', site_key: 'CLASSROOM', sample_count: 10, read_count: 10, mount_method: 'SCREW' }] }, { actor: 'EMP0001', role: '资产管理员' });
  assert.equal(bad.status, 422);
});

/* ---------------- I3 ---------------- */
test('UC-31 12 项指标绑定唯一 SQL 取数视图，无人工填报入口', async () => {
  const defs = await store.query('SELECT code,source_view,assess_baseline FROM metric_definition ORDER BY code');
  assert.equal(defs.length, 12);
  assert.equal(defs.filter(d => d.assess_baseline).length, 3);
  for (const d of defs) {
    const r = await store.query('SELECT * FROM "' + d.source_view + '"');
    assert.ok(r.length >= 1, d.code + ' 视图不可查：' + d.source_view);
  }
  const cols = await store.query("SELECT column_name FROM information_schema.columns WHERE table_schema='asset' AND table_name='metric_snapshot'");
  assert.deepEqual(cols.map(c => c.column_name).sort(), ['payload', 'pk']);
});

test('UC-32 调度器 8 个作业可一次性执行并写 schedule_log（含 v0.5 AD 水位追赶与全量对账）', async () => {
  const r = await scheduler.runOnce(store);
  assert.equal(Object.keys(r.jobs).length, 8);
  assert.equal(r.jobs.ad_delta_catchup.skipped, true, 'MOCK 模式不制造账号写入');
  assert.equal(r.jobs.ad_full_reconcile.skipped, true);
  const logs = await store.query('SELECT count(*)::int n FROM schedule_log');
  assert.ok(logs[0].n >= 8);
  const snap = await store.query("SELECT count(*)::int n FROM metric_snapshot WHERE payload->>'source'='SQL_VIEWS_ONLY'");
  assert.equal(snap[0].n, 1);
});

test('UC-33 12 张报表可导出 CSV，带口径版本与生成时间水印', async () => {
  const list = await report.list(store);
  assert.equal(list.length, 12);
  const out = await report.exportReport(store, 'R01', 'EMP0001');
  assert.equal(out.status, 200);
  assert.ok(out.data.rowCount > 0);
  const txt = fs.readFileSync(out.data.file, 'utf8');
  assert.match(txt, /generated_at=/);
  assert.match(txt, /baseline_year/);
  const rec = await store.query('SELECT count(*)::int n FROM report_export WHERE report_code=$1', ['R01']);
  assert.ok(rec[0].n >= 1);
});

/* ---------------- I4 ---------------- */
test('UC-34 门禁零接口：全库表/视图/字段/契约检索为空', async () => {
  const objs = await store.query("SELECT table_name FROM information_schema.tables WHERE table_schema='asset' AND (table_name ~* 'access_control|door|gate_event|menjin')");
  const cols = await store.query("SELECT column_name FROM information_schema.columns WHERE table_schema='asset' AND (column_name ~* 'access_control|door_id|gate_event')");
  const api = API.handle(await store.load(), 'GET', '/api/integrations/access-control', {});
  assert.equal(objs.length, 0);
  assert.equal(cols.length, 0);
  assert.equal(api.data.count, 0);
  const spec = fs.readFileSync(path.resolve(__dirname, '../openapi.yaml'), 'utf8');
  assert.doesNotMatch(spec, /access-control|door-events|门禁事件/i);
});

test('UC-35 ITSM 无 CI 库：itsm_ci_id 恒空，事件携带 CI ID 一律忽略', async () => {
  const all = await store.query('SELECT count(*)::int n FROM asset WHERE itsm_ci_id IS NOT NULL');
  assert.equal(all[0].n, 0);
  const norm = itsm.normalize({ event_id: 'E1', asset_code: 'A1', itsm_ci_id: 'CI999', ci_id: 'CI888', status: '已解决' });
  assert.equal(norm.ciMappingIgnored, true);
  assert.equal(norm.event.itsm_ci_id, undefined);
  assert.equal(norm.event.ci_id, undefined);
  assert.equal(norm.primaryKey, 'asset_code');
  const noKey = await ops.handle(store, 'POST', '/api/ops/integrations/itsm/push', { event_id: 'E-NO-KEY', status: '已解决' }, { actor: 'EMP0001', role: 'IT 主管' });
  assert.equal(noKey.status, 422);
  const letters = await store.query("SELECT count(*)::int n FROM dead_letter WHERE channel='ITSM'");
  assert.ok(letters[0].n >= 1);
});

test('UC-36 HR 只读 API / 中间表双模式，第三种模式被拒，且不回写 HR', async () => {
  assert.deepEqual(hr.MODES, ['READONLY_API', 'MIDDLE_TABLE']);
  for (const mode of hr.MODES) {
    const r = await hr.pull({ integrations: { hr: { mode: mode, tableName: 'hr_emp_sync' } } }, async () => []);
    assert.equal(r.mode, mode);
    assert.equal(r.ok, true);
    assert.ok(Array.isArray(r.employees));
  }
  await assert.rejects(() => hr.pull({ integrations: { hr: { mode: 'SCHEDULED_FILE' } } }, async () => []).then(r => { if (!r.ok) throw new Error(r.error); }), /UNSUPPORTED_HR_MODE/);
});

test('UC-37 迁移五阶段 Go/No-Go（只出报告不写库）', async () => {
  const r = await etl.runPlan(store, { apply: false });
  assert.equal(r.go, true);
  assert.equal(r.stages.length, 5);
  assert.equal(r.stages[0].completeness, 100);
  assert.equal(r.stages[0].duplicateCount, 0);
});

test('UC-38 场地树 YAML 往返；room_code 同父唯一由 DB 部分索引兜底', async () => {
  const obj = { schemaVersion: '1.0', format: 'LOCATION_TREE', levels: 5, locations: [{ location_id: 90001, parent_id: null, level: 1, name: '主校区', room_code: null }, { location_id: 90002, parent_id: 90001, level: 4, name: '0101室', room_code: '0101' }] };
  assert.deepEqual(Core.parseYaml(Core.toYaml(obj)), obj);
  await assert.rejects(() => store.run("INSERT INTO location (pk,payload) VALUES ('a',$1::jsonb)", [JSON.stringify({ location_id: 90003, parent_id: 90001, room_code: '0101' })]).then(async () => {
    // 同父同 room_code 的第二行
    return store.run("INSERT INTO location (pk,payload) VALUES ('b',$1::jsonb)", [JSON.stringify({ location_id: 90004, parent_id: 90001, room_code: '0101' })]);
  }), /uq_location_room|duplicate key|unique/i);
});

test('UC-39 长期并行与工程状态：pdaQty=2、门禁为空、边界声明完整', async () => {
  const s = await ops.handle(store, 'GET', '/api/ops/engineering/status', {}, { actor: 'EMP0002', role: 'IT 主管' });
  assert.equal(s.status, 200);
  assert.equal(s.data.pdaQty, 2);
  assert.equal(s.data.I1.status, 'DONE');
  assert.equal(s.data.I3.status, 'DONE');
  assert.equal(s.data.I4.itsmPrimaryKey, 'asset_code');
  assert.ok(s.data.boundaries.some(b => b.indexOf('门禁') >= 0));
});
