/* =============================================================================
 * v2.1 REST 冒烟验收（需先启动：node server.js --engine=pg --reset）
 * 覆盖：超管首登受限令牌 → 改密 → 配置项读写 RBAC → AD 配置/测试/同步 →
 *       Webhook HMAC 实时推送 → 状态 → 工程状态总览。
 * 运行：node engineering/scripts/smoke-v05.js
 * ============================================================================= */
'use strict';
const ad = require('../src/adapters/ad.js');
const BASE = process.env.SMOKE_BASE || 'http://127.0.0.1:8765';
let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('[PASS] ' + name + (detail ? ' -> ' + detail : '')); }
  else { failed++; console.log('[FAIL] ' + name + (detail ? ' -> ' + detail : '')); }
}
async function req(method, path, body, token, extraHeaders) {
  const headers = Object.assign({ 'Content-Type': 'application/json' }, extraHeaders || {});
  if (token) headers.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + path, { method: method, headers: headers, body: method === 'GET' ? undefined : JSON.stringify(body || {}) });
  let j = {}; try { j = await r.json(); } catch (e) { }
  return { status: r.status, data: j };
}

(async () => {
  /* 1. 超管引导登录：首登受限令牌 */
  const l = await req('POST', '/api/auth/login', { emp_id: 'admin', password: 'Admin@2026' });
  check('超管引导登录返回 setup 受限令牌', l.status === 200 && l.data.setup === true && l.data.must_change_password === true,
    'role=' + l.data.role + ' protected=' + l.data.protected);
  const setupToken = l.data.token;
  const sr = await req('GET', '/api/settings/defaults', null, setupToken);
  const sb = await req('GET', '/api/bootstrap', null, setupToken);
  check('受限令牌可读配置、不可访问业务接口', sr.status === 200 && sb.status === 403,
    'defaults=' + sr.status + ' bootstrap=' + sb.status + '（' + (sb.data.message || '') + '）');

  /* 2. 改密后取得完整令牌 */
  const cp = await req('POST', '/api/auth/change-password',
    { old_password: 'Admin@2026', new_password: 'SmokeAdmin@2026#' }, setupToken);
  check('首登改密成功并签发完整令牌', cp.status === 200 && cp.data.must_change_password === false,
    'status=' + cp.status);
  const token = cp.data.token || setupToken;
  const after = await req('GET', '/api/bootstrap', null, token);
  check('完整令牌可访问业务接口', after.status === 200, 'assets=' + (after.data.assets || 0));

  /* 3. 配置注册表 + RBAC 双防线 */
  const reg = await req('GET', '/api/settings/defaults', null, token);
  check('默认配置注册表 34 项 / 8 组且密钥掩码',
    reg.status === 200 && reg.data.total === 34 && reg.data.groups.length === 8 &&
    reg.data.items.filter(i => i.secret).every(i => !i.value || i.value === '******'),
    'total=' + reg.data.total + ' writable=' + reg.data.superAdmin.writableKeys);
  const itLogin = await req('POST', '/api/auth/login', { emp_id: 'EMP0002', password: 'Asset@2026' });
  const itWrite = await req('PUT', '/api/settings/ad', { ad: { syncMode: 'WEBHOOK' } }, itLogin.data.token);
  check('IT 主管写 AD 配置被 403', itWrite.status === 403, itWrite.data.message);

  /* 4. 超管配置 AD 服务器与同步方式 */
  const saved = await req('PUT', '/api/settings/ad', {
    ad: {
      server: { transport: 'MOCK', host: 'dc.school.edu.cn', port: 636,
        baseDN: 'DC=school,DC=edu,DC=cn', bindDN: 'CN=svc-asset,OU=Service,DC=school,DC=edu,DC=cn',
        bindPassword: 'PLACEHOLDER', tlsVerify: true },
      syncMode: 'WEBHOOK', pollIntervalSec: 20, realtimeSlaSec: 5, empIdSource: 'employeeID',
      webhook: { secret: 'smoke-webhook-secret-2026' }
    }
  }, token);
  check('超管保存 AD 配置成功且密钥掩码', saved.status === 200 && saved.data.ad.server.bindPassword === '******' &&
    saved.data.ad.syncMode === 'WEBHOOK', 'syncMode=' + (saved.data.ad || {}).syncMode);
  const cfgGet = await req('GET', '/api/settings/ad', null, token);
  check('GET 配置不返回绑定密码明文', JSON.stringify(cfgGet.data).indexOf('PLACEHOLDER') < 0, 'masked');

  /* 5. 连接探测 / 同步批次 */
  const test = await req('POST', '/api/integrations/ad/test', {}, token);
  check('AD 连接探测 GO（MOCK 明确标注）', test.status === 200 && test.data.go === true && test.data.mock === true,
    'checks=' + (test.data.checks || []).length);
  const sync = await req('POST', '/api/integrations/ad/sync', { batchNo: 'SMOKE-AD-1' }, token);
  const idem = await req('POST', '/api/integrations/ad/sync', { batchNo: 'SMOKE-AD-1' }, token);
  check('AD 同步批次 + batchNo 幂等', sync.status === 200 && idem.data.idempotent === true,
    'rows=' + (sync.data.log || {}).rows + ' hwm=' + (sync.data.log || {}).hwm);

  /* 6. Webhook HMAC 实时推送（含篡改拒绝） */
  const raw = JSON.stringify({ events: [{
    event_id: 'SMOKE-AD-EVT-1', object_guid: 'SMOKE-GUID-1', usn: 99001, change_type: 'UPSERT',
    employee_id: 'EMP0005', sAMAccountName: 'u0005', displayName: '冒烟测试账号',
    dn: 'CN=冒烟测试,OU=Staff,DC=school,DC=edu,DC=cn',
    memberOf: ['CN=Asset-Admins,OU=Groups,DC=school,DC=edu,DC=cn'],
    userAccountControl: 512, whenChanged: new Date().toISOString()
  }] });
  const ts = Math.floor(Date.now() / 1000);
  const sig = ad.signWebhook(raw, 'smoke-webhook-secret-2026', ts);
  const push = await fetch(BASE + '/api/integrations/ad/events', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-AD-Signature': sig, 'X-AD-Timestamp': String(ts) }, body: raw
  });
  const pushJ = await push.json();
  check('Webhook 验签通过并实时入库', push.status === 200 && pushJ.accepted === 1 && pushJ.writebackToAd === false,
    'accepted=' + pushJ.accepted + ' hwm=' + pushJ.hwm);
  const tamper = await fetch(BASE + '/api/integrations/ad/events', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-AD-Signature': sig, 'X-AD-Timestamp': String(ts) }, body: raw + 'x'
  });
  check('篡改 Webhook 签名/正文被 401', tamper.status === 401, 'status=' + tamper.status);
  const dup = await fetch(BASE + '/api/integrations/ad/events', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-AD-Signature': sig, 'X-AD-Timestamp': String(ts) }, body: raw
  });
  const dupJ = await dup.json();
  check('重复事件 event_id 幂等', dup.status === 200 && dupJ.idempotent === 1, 'idempotent=' + dupJ.idempotent);

  /* 7. 状态 / 默认配置批量保存 / 工程状态 */
  const st = await req('GET', '/api/integrations/ad/status', null, token);
  check('AD 状态含 HWM / 延迟 / 禁止回写', st.status === 200 && st.data.usnHighWater > 0 && st.data.writebackToAd === false,
    'hwm=' + st.data.usnHighWater + ' accounts=' + st.data.accounts);
  const batch = await req('PUT', '/api/settings/defaults', {
    items: { 'identity.ad.pollIntervalSec': 25, 'identity.auth.tokenTtlHours': 10, 'inventory.planNo': 'INV-2027' }
  }, token);
  check('超管批量保存默认配置（跨组、留痕）', batch.status === 200 && batch.data.changed === 3,
    'groups=' + (batch.data.groups || []).join('/'));
  const imm = await req('PUT', '/api/settings/defaults', { items: { 'tags.mountMethod': 'SCREW' } }, token);
  check('不可变配置项被 422 拒绝', imm.status === 422, imm.data.message);
  const logs = await req('GET', '/api/settings/config-logs', null, token);
  check('配置变更日志可查（只追加、脱敏）', logs.status === 200 && logs.data.total >= 4, 'total=' + logs.data.total);
  const eng = await req('GET', '/api/ops/engineering/status', null, itLogin.data.token);
  check('工程状态含 v0.5 段', eng.status === 200 && eng.data.v05 && eng.data.v05.configItems === 34,
    'mode=' + (eng.data.v05 || {}).adSyncMode + ' transport=' + (eng.data.v05 || {}).adTransport);
  const ac = await req('GET', '/api/integrations/access-control', null, itLogin.data.token);
  check('门禁仍为零接口', ac.status === 200 && ac.data.count === 0, 'count=' + ac.data.count);

  console.log('\n结果：' + passed + '/' + (passed + failed) + ' 通过，' + failed + ' 失败');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('[SMOKE FAILED] ' + e.stack); process.exit(1); });
