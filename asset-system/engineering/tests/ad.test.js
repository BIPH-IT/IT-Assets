/* =============================================================================
 * v0.5 工程化自动化测试（UC-45 ~ UC-54）
 * 在真实 PostgreSQL 引擎（PGlite / PG 16 方言）上验证：
 *   AD 表结构、超管引导账号与首登改密、配置写 RBAC、LDAP/MOCK 适配器、
 *   Webhook HMAC、账号供给与字段边界、AD Bind 登录、配置注册表与回滚、
 *   只追加保护、状态与指标视图。
 * 运行：node --test engineering/tests/ad.test.js
 * ============================================================================= */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Core = require('../../public/core.js');
const API = require('../../public/api.js');
const { Store } = require('../src/store.js');
const rbac = require('../src/rbac.js');
const auth = require('../src/auth.js');
const ad = require('../src/adapters/ad.js');
const ops = require('../src/ops.js');
const scheduler = require('../src/scheduler.js');

let store;
test.before(async () => {
  store = await Store.create();
  await store.replaceAll(Core.seed());
  await auth.seedUsers(store);
  await ops.seedDevices(store);
});
test.after(async () => { if (store) await store.close(); });

/* ---------------- I1 增量：表结构与角色 ---------------- */
test('UC-45 v0.5 SQL 模式：AD 四张表 + app_user 五个扩展列 + 只追加触发器', async () => {
  const cols = await store.query("SELECT column_name FROM information_schema.columns WHERE table_schema='asset' AND table_name='app_user'");
  const names = cols.map(c => c.column_name);
  ['source', 'ad_object_guid', 'must_change_password', 'protected', 'last_ad_sync_at'].forEach(c => assert.ok(names.indexOf(c) >= 0, '缺列 ' + c));
  const t = await store.query("SELECT tablename FROM pg_tables WHERE schemaname='asset' AND tablename IN ('ad_account','ad_change_event','ad_sync_log','config_change_log') ORDER BY tablename");
  assert.equal(t.length, 4);
  const views = await store.query("SELECT viewname FROM pg_views WHERE schemaname='asset' AND viewname LIKE 'v_ad_%' ORDER BY viewname");
  assert.deepEqual(views.map(v => v.viewname), ['v_ad_account_coverage', 'v_ad_sync_lag']);
  assert.equal(rbac.ROLES.length, 7);
  assert.ok(rbac.ROLES.indexOf('超级管理员') >= 0);
});

test('UC-46 RBAC：配置写仅超管；IT 主管 403；首登 SETUP 令牌受限', async () => {
  assert.equal(rbac.authorize('超级管理员', 'PUT', '/api/settings/defaults').ok, true);
  assert.equal(rbac.authorize('超级管理员', 'PUT', '/api/settings/ad').ok, true);
  const it = rbac.authorize('IT 主管', 'PUT', '/api/settings/ad');
  assert.equal(it.ok, false);
  assert.match(it.reason, /超级管理员/);
  assert.equal(rbac.authorize('资产管理员', 'PUT', '/api/settings/defaults').ok, false);
  assert.equal(rbac.authorize('SERVICE', 'POST', '/api/integrations/ad/events').ok, true);
  assert.equal(rbac.authorize('SETUP', 'POST', '/api/auth/change-password').ok, true);
  assert.equal(rbac.authorize('SETUP', 'GET', '/api/settings/defaults').ok, true);
  const blocked = rbac.authorize('SETUP', 'POST', '/api/inventory/plans');
  assert.equal(blocked.ok, false);
  assert.match(blocked.reason, /SETUP_REQUIRED/);
  // 业务域：超管也不越过领域层
  assert.equal(rbac.authorize('超级管理员', 'PUT', '/api/assets/IT-NB-26-00001').ok, true);
});

test('UC-47 默认超管引导：protected + 首登受限令牌 → 改密 → 完整令牌', async () => {
  const sa = await auth.superAdminState(store);
  assert.equal(sa.emp_id, 'admin');
  assert.equal(sa.role, '超级管理员');
  assert.equal(sa.protected, true);
  assert.equal(sa.must_change_password, true);
  const l = await auth.login(store, 'admin', auth.SUPER_ADMIN_PASSWORD, '127.0.0.1');
  assert.equal(l.status, 200);
  assert.equal(l.data.must_change_password, true);
  assert.equal(l.data.setup, true);
  assert.equal(auth.verifyToken(l.data.token).payload.setup, true);
  const weak = await auth.changePassword(store, 'admin', auth.SUPER_ADMIN_PASSWORD, 'abc', '127.0.0.1');
  assert.equal(weak.status, 422);
  const wrong = await auth.changePassword(store, 'admin', 'wrong-old', 'NewAdmin@2026#', '127.0.0.1');
  assert.equal(wrong.status, 401);
  const changed = await auth.changePassword(store, 'admin', auth.SUPER_ADMIN_PASSWORD, 'NewAdmin@2026#', '127.0.0.1');
  assert.equal(changed.status, 200);
  assert.equal(auth.verifyToken(changed.data.token).payload.setup, undefined);
  const again = await auth.login(store, 'admin', 'NewAdmin@2026#', '127.0.0.1');
  assert.equal(again.status, 200);
  assert.equal(again.data.must_change_password, false);
  const st = await auth.superAdminState(store);
  assert.equal(st.must_change_password, false);
});

/* ---------------- 适配器与 Webhook ---------------- */
test('UC-48 AD 适配器：MOCK 影子目录、uSN 水位增量、组→角色映射', async () => {
  const cfg = Core.defaultAdConfig();
  const t = ad.createTransport(cfg);
  assert.equal(t.kind, 'MOCK');
  const d0 = await ad.pullDelta(cfg, 0);
  assert.equal(d0.ok, true);
  assert.equal(d0.entries.length, 8);
  assert.equal(d0.maxUsn, 9108);
  const d1 = await ad.pullDelta(cfg, 9105);
  assert.equal(d1.entries.length, 3);
  assert.equal(d1.maxUsn, 9108);
  const full = await ad.fullReconcile(cfg);
  assert.equal(full.entries.length, 8);
  assert.equal(ad.roleOf(['CN=Asset-Admins,OU=Groups,DC=x'], cfg), '资产管理员');
  assert.equal(ad.roleOf(['CN=IT-Managers,OU=Groups,DC=x'], cfg), 'IT 主管');
  assert.equal(ad.roleOf(['CN=Unknown,OU=Groups,DC=x'], cfg), '使用人');
  // 默认禁止 AD 组授予超管
  const withSa = Object.assign({}, cfg, { roleMapping: [{ group: 'CN=Asset-SuperAdmins', role: '超级管理员' }] });
  assert.equal(ad.roleOf(['CN=Asset-SuperAdmins,OU=G,DC=x'], withSa), '使用人');
  const enabled = Object.assign({}, withSa, { allowAdProvisionSuperAdmin: true });
  assert.equal(ad.roleOf(['CN=Asset-SuperAdmins,OU=G,DC=x'], enabled), '超级管理员');
  assert.equal(ad.isActive({ userAccountControl: 514, change_type: 'UPSERT' }), false);
  assert.equal(ad.isActive({ userAccountControl: 512, change_type: 'UPSERT' }), true);
  assert.equal(Core.AD_SYNC_MODES.length, 4);
  assert.equal(ad.NOTIFY_OID, '1.2.840.113556.1.4.528');
  assert.equal(ad.DIRSYNC_OID, '1.2.840.113556.1.4.841');
});

test('UC-49 Webhook：HMAC-SHA256 验签通过，篡改 / 过期 / 缺密钥均拒绝', async () => {
  const secret = 'test-webhook-secret-2026', body = JSON.stringify({ events: [{ event_id: 'E1' }] });
  const ts = Math.floor(Date.now() / 1000);
  const sig = ad.signWebhook(body, secret, ts);
  assert.equal(ad.verifyWebhook(body, sig, ts, secret, 300).ok, true);
  assert.equal(ad.verifyWebhook(body + 'x', sig, ts, secret, 300).ok, false);
  assert.equal(ad.verifyWebhook(body, 'sha256=deadbeef', ts, secret, 300).ok, false);
  const expired = ad.verifyWebhook(body, ad.signWebhook(body, secret, ts - 600), ts - 600, secret, 300);
  assert.equal(expired.ok, false);
  assert.match(expired.reason, /TIMESTAMP/);
  assert.equal(ad.verifyWebhook(body, sig, ts, '', 300).ok, false);
});

/* ---------------- 领域注册表与工程联动 ---------------- */
test('UC-50 默认配置中心：34 项 / 8 组、超管批量保存、日志留痕、整批回滚', async () => {
  const reg = API.handle(Core.seed(), 'GET', '/api/settings/defaults', {}).data;
  assert.equal(reg.total, 34);
  assert.equal(reg.groups.length, 8);
  assert.ok(reg.items.filter(i => i.immutable).length >= 5);
  assert.ok(reg.items.filter(i => i.secret).every(i => !i.value || i.value === '******'));

  const db = Core.seed();
  const saved = API.handle(db, 'PUT', '/api/settings/defaults', {
    items: {
      'identity.ad.server.transport': 'MOCK',
      'identity.ad.server.host': 'dc.school.edu.cn',
      'identity.ad.syncMode': 'DELTA_POLL',
      'identity.ad.pollIntervalSec': 20,
      'identity.auth.tokenTtlHours': 12
    }, role: '超级管理员', actor: 'admin'
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.changed, 5);
  assert.equal(Core.getPath(db.settings, 'identity.ad.syncMode'), 'DELTA_POLL');
  assert.equal(Core.getPath(db.settings, 'identity.auth.tokenTtlHours'), 12);
  assert.equal(db.configChangeLog.length, 5);
  const bad = API.handle(db, 'PUT', '/api/settings/defaults', {
    items: { 'inventory.windowStart': '2027-03-01', 'inventory.windowEnd': '2027-01-01', 'identity.auth.tokenTtlHours': 24 },
    role: '超级管理员', actor: 'admin'
  });
  assert.equal(bad.status, 422);
  assert.equal(Core.getPath(db.settings, 'identity.auth.tokenTtlHours'), 12, '整批回滚');
  assert.equal(Core.getPath(db.settings, 'inventory.windowStart'), '2027-01-18');
  assert.equal(db.configChangeLog.length, 5, '失败批次不留日志');
  const imm = API.handle(db, 'PUT', '/api/settings/defaults', { items: { 'tags.mountMethod': 'SCREW' }, role: '超级管理员' });
  assert.equal(imm.status, 422);
  const nonSa = API.handle(db, 'PUT', '/api/settings/defaults', { items: { 'identity.ad.server.host': 'x' }, role: 'IT 主管' });
  assert.equal(nonSa.status, 403);
});

test('UC-51 AD 运维拉取：领域事件入库 + 账号供给 + 字段边界 + 保护账号不可覆盖', async () => {
  const empBefore = await store.query("SELECT count(*)::int n, sum(hashtext(payload::text))::bigint h FROM employee_ref");
  const res = await ops.handle(store, 'POST', '/api/ops/integrations/ad/pull', {}, { actor: 'SERVICE', role: 'SERVICE' });
  assert.equal(res.status, 200);
  assert.equal(res.data.transport, 'MOCK');
  assert.equal(res.data.entries, 8);
  assert.equal(res.data.domain.accepted, 8);
  assert.ok(res.data.provisioned >= 7);
  assert.equal(res.data.writebackToAd, false);
  assert.equal(res.data.passwordHash, 'AD_BIND_ONLY$');

  const users = await store.query("SELECT emp_id,name,role,active,source,password_hash FROM app_user WHERE source='AD' ORDER BY emp_id");
  assert.ok(users.length >= 7);
  assert.ok(users.every(u => u.password_hash === 'AD_BIND_ONLY$'), 'AD 密码不得落盘');
  const adminUser = users.find(u => u.emp_id === 'EMP0201');
  assert.equal(adminUser.role, '资产管理员');
  const disabled = users.find(u => u.emp_id === 'EMP0206');
  assert.equal(disabled.active, false);
  const plain = users.find(u => u.emp_id === 'EMP0205');
  assert.equal(plain.role, '使用人', '无组命中 → 最小权限');

  const empAfter = await store.query("SELECT count(*)::int n, sum(hashtext(payload::text))::bigint h FROM employee_ref");
  assert.deepEqual(empAfter[0], empBefore[0], 'HR 组织投影不得被 AD 同步改动');

  // 受保护的超管引导账号不可被 AD 供给覆盖
  const override = await ad.provision(store, [{ object_guid: '{OVERRIDE}', usn: 9999, employee_id: 'admin',
    displayName: '伪造超管', memberOf: [], userAccountControl: 512, change_type: 'UPSERT' }], Core.defaultAdConfig());
  assert.equal(override.upserted, 0);
  assert.equal(override.skippedProtected, 1);
  const sa = await store.query("SELECT role,name,protected FROM app_user WHERE emp_id='admin'");
  assert.equal(sa[0].role, '超级管理员');
  assert.equal(sa[0].name, '默认超级管理员');
});

test('UC-52 AD Bind 登录：密码不落盘、本地改密被拒、MOCK 绑定开关生效', async () => {
  const denied = await auth.login(store, 'EMP0201', 'anything', '127.0.0.1');
  assert.equal(denied.status, 401, 'AD_MOCK_BIND 未开启时不得误放行');
  const localChange = await auth.changePassword(store, 'EMP0201', 'old', 'NewPass@2026#', '127.0.0.1');
  assert.equal(localChange.status, 422);
  assert.match(localChange.data.message, /域控管理/);
  const prev = process.env.AD_MOCK_BIND;
  process.env.AD_MOCK_BIND = '1';
  try {
    const okLogin = await auth.login(store, 'EMP0201', process.env.AD_MOCK_PASSWORD || 'Ad@2026', '127.0.0.1');
    assert.equal(okLogin.status, 200);
    assert.equal(okLogin.data.authMode, 'AD_BIND');
    assert.equal(okLogin.data.role, '资产管理员');
    const wrong = await auth.login(store, 'EMP0201', 'wrong', '127.0.0.1');
    assert.equal(wrong.status, 401);
  } finally {
    if (prev === undefined) delete process.env.AD_MOCK_BIND; else process.env.AD_MOCK_BIND = prev;
  }
});

test('UC-53 AD 状态 / 幂等 / 乱序水位 / 只追加保护', async () => {
  const db = Core.seed();
  const base = { object_guid: 'G1', usn: 500, employee_id: 'EMP0005', sAMAccountName: 'u5',
    displayName: 'U5', memberOf: ['CN=Asset-Admins,DC=x'], userAccountControl: 512, whenChanged: new Date().toISOString() };
  const a = API.handle(db, 'POST', '/api/integrations/ad/events', { events: [Object.assign({ event_id: 'EV-1' }, base)] });
  const b = API.handle(db, 'POST', '/api/integrations/ad/events', { events: [Object.assign({ event_id: 'EV-1' }, base)] });
  const c = API.handle(db, 'POST', '/api/integrations/ad/events', { events: [Object.assign({ event_id: 'EV-2' }, base, { usn: 499 })] });
  assert.equal(a.status, 200);
  assert.equal(b.data.idempotent, 1);
  assert.equal(c.data.stale, 1);
  const st = API.handle(db, 'GET', '/api/integrations/ad/status', {}).data;
  assert.equal(st.usnHighWater, 500);
  assert.equal(st.writebackToAd, false);
  assert.equal(st.passwordSync, false);
  assert.equal(st.accounts, 1);

  // DB 侧只追加触发器（ad_change_event / ad_sync_log / config_change_log）
  await assert.rejects(async () => { await store.run("UPDATE ad_change_event SET payload='{}'::jsonb WHERE true"); }, /APPEND_ONLY/);
  // 先落一行再触发行级 BEFORE DELETE（空表 DELETE 不会触发行级触发器）
  await store.run("INSERT INTO config_change_log (pk,payload) VALUES ('TEST-APPEND-ONLY','{\"change_id\":9999,\"key\":\"test\",\"actor\":\"test\",\"at\":\"2026-11-20T00:00:00Z\"}'::jsonb) ON CONFLICT DO NOTHING");
  await assert.rejects(async () => { await store.run("DELETE FROM config_change_log WHERE pk='TEST-APPEND-ONLY'"); }, /APPEND_ONLY/);
});

test('UC-54 调度器 8 作业 + 工程状态 v0.5 段 + 门禁仍为零', async () => {
  assert.equal(scheduler.JOBS.length, 8);
  const r = await scheduler.runOnce(store, 'ad_delta_catchup');
  assert.equal(Object.keys(r.jobs).length, 1);
  assert.equal(r.jobs.ad_delta_catchup.skipped, true);
  const status = await ops.handle(store, 'GET', '/api/ops/engineering/status', {}, { actor: 'SERVICE', role: 'SERVICE' });
  assert.equal(status.status, 200);
  assert.equal(status.data.v05.status, 'IMPLEMENTED');
  assert.equal(status.data.v05.configItems, 34);
  assert.equal(status.data.v05.writebackToAd, false);
  assert.deepEqual(status.data.v05.adModes, ['NOTIFY', 'WEBHOOK', 'DELTA_POLL', 'FULL_ONLY']);
  const ac = API.handle(Core.seed(), 'GET', '/api/integrations/access-control', {}).data;
  assert.equal(ac.count, 0);
  assert.equal(ac.endpoints.length, 0);
});
