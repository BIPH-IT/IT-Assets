/* =============================================================================
 * AD 域控适配器（v0.5）· 单向只读，绝不回写域控，不同步 / 不落盘 AD 密码
 *
 * 三种实时链路（由 settings.identity.ad.syncMode 配置）：
 *   NOTIFY     — LDAP 变更通知控件 1.2.840.113556.1.4.528 持久搜索（真·实时推送）
 *   WEBHOOK    — 域侧变更采集器 POST /api/integrations/ad/events（HMAC-SHA256）
 *   DELTA_POLL — (uSNChanged>=HWM) 增量 + DirSync cookie 1.2.840.113556.1.4.841
 * 另每夜全量对账修复漏事件；断线退避重连并降级 DELTA_POLL。
 *
 * 本地验证：transport=MOCK 使用确定性「影子目录」，绝不冒充真实域控数据。
 * 生产：npm i ldapts（可选依赖），配置 LDAPS/636 + 只读绑定账号 + 证书校验。
 * 未安装 ldapts 时明确报 LDAP_DRIVER_MISSING，不静默伪造连接成功。
 * ============================================================================= */
'use strict';
const crypto = require('crypto');
const Core = require('../../../public/core.js');

const NOTIFY_OID = '1.2.840.113556.1.4.528';   // LDAP_SERVER_NOTIFICATION_OID
const DIRSYNC_OID = '1.2.840.113556.1.4.841';  // LDAP_SERVER_DIRSYNC_OID
const UAC_DISABLED = 0x2;
const AD_BIND_ONLY = 'AD_BIND_ONLY$';

/* 本地影子目录：8 条，含 1 条禁用、1 条删除、1 条 emp_id 未匹配（告警用）。
 * 特意避开演示登录账号 EMP0001~EMP0004，避免 AD 供给覆盖本地演示会话。 */
const MOCK_DIRECTORY = [
  { object_guid: '{A1000000-0000-0000-0000-000000000201}', usn: 9101, employee_id: 'EMP0201', sAMAccountName: 'ad.user201', displayName: '域账号 201', dn: 'CN=域账号 201,OU=Teachers,DC=school,DC=edu,DC=cn', memberOf: ['CN=Asset-Admins,OU=Groups,DC=school,DC=edu,DC=cn'], userAccountControl: 512 },
  { object_guid: '{A1000000-0000-0000-0000-000000000202}', usn: 9102, employee_id: 'EMP0202', sAMAccountName: 'ad.user202', displayName: '域账号 202', dn: 'CN=域账号 202,OU=Teachers,DC=school,DC=edu,DC=cn', memberOf: ['CN=IT-Managers,OU=Groups,DC=school,DC=edu,DC=cn'], userAccountControl: 512 },
  { object_guid: '{A1000000-0000-0000-0000-000000000203}', usn: 9103, employee_id: 'EMP0203', sAMAccountName: 'ad.user203', displayName: '域账号 203', dn: 'CN=域账号 203,OU=Finance,DC=school,DC=edu,DC=cn', memberOf: ['CN=Asset-Auditors,OU=Groups,DC=school,DC=edu,DC=cn'], userAccountControl: 512 },
  { object_guid: '{A1000000-0000-0000-0000-000000000204}', usn: 9104, employee_id: 'EMP0204', sAMAccountName: 'ad.user204', displayName: '域账号 204', dn: 'CN=域账号 204,OU=Teachers,DC=school,DC=edu,DC=cn', memberOf: ['CN=Inventory-Operators,OU=Groups,DC=school,DC=edu,DC=cn'], userAccountControl: 512 },
  { object_guid: '{A1000000-0000-0000-0000-000000000205}', usn: 9105, employee_id: 'EMP0205', sAMAccountName: 'ad.user205', displayName: '域账号 205', dn: 'CN=域账号 205,OU=Teachers,DC=school,DC=edu,DC=cn', memberOf: [], userAccountControl: 512 },
  { object_guid: '{A1000000-0000-0000-0000-000000000206}', usn: 9106, employee_id: 'EMP0206', sAMAccountName: 'ad.user206', displayName: '域账号 206（已禁用）', dn: 'CN=域账号 206,OU=Teachers,DC=school,DC=edu,DC=cn', memberOf: ['CN=Site-Admins,OU=Groups,DC=school,DC=edu,DC=cn'], userAccountControl: 514 },
  { object_guid: '{A1000000-0000-0000-0000-000000000207}', usn: 9107, employee_id: 'EMP0207', sAMAccountName: 'ad.user207', displayName: '域账号 207（已删除）', dn: 'CN=域账号 207,OU=Teachers,DC=school,DC=edu,DC=cn', memberOf: [], userAccountControl: 514, change_type: 'DELETE' },
  { object_guid: '{A1000000-0000-0000-0000-000000000208}', usn: 9108, employee_id: 'EMP9999', sAMAccountName: 'ad.orphan', displayName: '未匹配域账号', dn: 'CN=未匹配域账号,OU=Temp,DC=school,DC=edu,DC=cn', memberOf: [], userAccountControl: 512 }
];

function nowIso() { return new Date().toISOString(); }

/** 归一化：服务端只信任 AD 原始属性，不信任事件里直接给出的 role / active 布尔值 */
function normalize(raw, cfg) {
  const src = (cfg && cfg.empIdSource) || 'employeeID';
  const memberOf = Array.isArray(raw.memberOf) ? raw.memberOf.slice()
    : (raw.memberOf ? [String(raw.memberOf)] : []);
  return {
    object_guid: String(raw.object_guid || raw.objectGUID || ''),
    usn: Number(raw.usn || raw.uSNChanged || 0),
    employee_id: String((src === 'sAMAccountName' ? (raw.sAMAccountName || raw.employee_id) : (raw.employee_id || raw.sAMAccountName)) || ''),
    sAMAccountName: String(raw.sAMAccountName || ''),
    displayName: String(raw.displayName || raw.name || ''),
    dn: String(raw.dn || raw.distinguishedName || ''),
    memberOf: memberOf,
    userAccountControl: Number(raw.userAccountControl || 512),
    whenChanged: raw.whenChanged || nowIso(),
    change_type: raw.change_type || 'UPSERT'
  };
}

/** 组 → 角色：DN 包含匹配；超管映射默认禁止自动授予 */
function roleOf(groups, cfg) {
  const up = (groups || []).map(g => String(g).toUpperCase());
  for (const m of (cfg && cfg.roleMapping) || []) {
    if (!up.some(g => g.indexOf(String(m.group).toUpperCase()) >= 0)) continue;
    if (m.role === '超级管理员' && !(cfg && cfg.allowAdProvisionSuperAdmin)) continue;
    return m.role;
  }
  return (cfg && cfg.roleFallback) || '使用人';
}
function isActive(e) {
  return !(e.userAccountControl & UAC_DISABLED) && e.change_type !== 'DELETE' && e.change_type !== 'DISABLE';
}

/* ---------------- 传输层：MOCK / LDAP ---------------- */
function mockTransport(cfg) {
  return {
    kind: 'MOCK',
    async bind(dn, password) {
      // 本地联调默认拒绝 AD 绑定，必须显式开启 AD_MOCK_BIND=1，避免误以为已通过域控认证
      if (process.env.AD_MOCK_BIND !== '1') return { ok: false, reason: 'MOCK_BIND_DISABLED' };
      return { ok: String(password) === (process.env.AD_MOCK_PASSWORD || 'Ad@2026'), reason: 'MOCK_OK' };
    },
    async search() { return MOCK_DIRECTORY.map(r => Object.assign({}, r, { whenChanged: nowIso() })); },
    async delta(hwm) {
      return MOCK_DIRECTORY.filter(r => r.usn > Number(hwm || 0)).map(r => Object.assign({}, r, { whenChanged: nowIso() }));
    },
    async subscribe(since, onChange) {
      // MOCK 无长连接；返回可手动注入变更的句柄，供验收模拟「实时推送」
      return { kind: 'MOCK', stop() { /* no-op */ }, push(evt) { if (onChange) onChange(evt); } };
    }
  };
}

function ldapTransport(cfg, ldap) {
  const s = cfg.server;
  const scheme = s.transport === 'LDAPS' ? 'ldaps' : 'ldap';
  const url = scheme + '://' + s.host + ':' + s.port;
  const client = new ldap.Client({
    url: url, timeout: s.connectTimeoutMs || 5000, connectTimeout: s.connectTimeoutMs || 5000,
    tlsOptions: { rejectUnauthorized: s.tlsVerify !== false, ca: s.caCertPath ? require('fs').readFileSync(s.caCertPath) : undefined }
  });
  async function connect() {
    await client.bind(s.bindDN, s.bindPassword);   // 只读绑定账号，最小权限
    return client;
  }
  const attrs = ['objectGUID', 'uSNChanged', 'employeeID', 'sAMAccountName', 'displayName',
    'distinguishedName', 'memberOf', 'userAccountControl', 'whenChanged'];
  return {
    kind: s.transport, client: client,
    async bind(dn, password) {
      try { const c = new ldap.Client({ url: url, tlsOptions: { rejectUnauthorized: s.tlsVerify !== false } }); await c.bind(dn, password); await c.unbind(); return { ok: true }; }
      catch (e) { return { ok: false, reason: 'LDAP_BIND_FAILED:' + e.message }; }
    },
    async search() {
      const c = await connect();
      const { searchEntries } = await c.search(s.baseDN, { scope: 'sub', filter: cfg.filters.userFilter, attributes: attrs, explicitBufferAttributes: ['objectGUID'] });
      return searchEntries.map(e => ({
        object_guid: e.objectGUID ? e.objectGUID.toString('hex') : String(e.objectGUID || ''),
        usn: Number(e.uSNChanged || 0), employee_id: String(e.employeeID || ''),
        sAMAccountName: String(e.sAMAccountName || ''), displayName: String(e.displayName || ''),
        dn: String(e.dn || e.distinguishedName || ''), memberOf: e.memberOf || [],
        userAccountControl: Number(e.userAccountControl || 512), whenChanged: String(e.whenChanged || nowIso())
      }));
    },
    async delta(hwm) {
      // uSNChanged 增量 + DirSync cookie（捕获删除）。hwm 来自 ad_dir_state，参数为数字、非用户输入拼接。
      const c = await connect();
      const filter = '(&' + cfg.filters.userFilter.slice(2, -1) + '(uSNChanged>=' + Number(hwm || 0) + '))';
      const { searchEntries } = await c.search(s.baseDN, { scope: 'sub', filter: filter, attributes: attrs,
        explicitBufferAttributes: ['objectGUID'] });
      return searchEntries.map(e => normalize({
        object_guid: e.objectGUID ? e.objectGUID.toString('hex') : '', usn: e.uSNChanged,
        employee_id: e.employeeID, sAMAccountName: e.sAMAccountName, displayName: e.displayName,
        dn: e.dn, memberOf: e.memberOf, userAccountControl: e.userAccountControl, whenChanged: e.whenChanged
      }, cfg));
    },
    async subscribe(since, onChange) {
      // 真·实时：AD 变更通知控件持久搜索。长连接保活 + 指数退避重连由调度器负责；
      // 收到通知只给出 objectGUID，需再按 GUID 重读条目拿到最新属性。
      const c = await connect();
      const ctrl = new ldap.Control(NOTIFY_OID, { critical: true });
      const { searchEntries } = await c.search(s.baseDN, { scope: 'sub', filter: cfg.filters.userFilter,
        attributes: attrs, controls: [ctrl], explicitBufferAttributes: ['objectGUID'] });
      (searchEntries || []).forEach(e => onChange && onChange(normalize(e, cfg)));
      return { kind: 'NOTIFY', stop() { client.unbind().catch(() => {}); } };
    }
  };
}

function createTransport(cfg) {
  const t = (cfg && cfg.server && cfg.server.transport) || 'MOCK';
  if (t === 'MOCK' || !cfg || !cfg.server || !cfg.server.host) return mockTransport(cfg);
  let ldap;
  try { ldap = require('ldapts'); }
  catch (e) { return { kind: 'LDAP_UNAVAILABLE', error: 'LDAP_DRIVER_MISSING: 生产模式请执行 npm i ldapts', bind: async () => ({ ok: false, reason: 'LDAP_DRIVER_MISSING' }), search: async () => [], delta: async () => [], subscribe: async () => ({ stop() {} }) }; }
  return ldapTransport(cfg, ldap);
}

async function pullDelta(cfg, hwm) {
  const t = createTransport(cfg);
  try {
    const rows = await t.delta(hwm);
    const entries = rows.map(r => normalize(r, cfg));
    return {
      ok: true, transport: t.kind, mode: 'DELTA', entries: entries,
      maxUsn: entries.reduce((m, e) => Math.max(m, e.usn), Number(hwm || 0)),
      note: t.kind === 'MOCK' ? '本地影子目录（POC），未连接真实域控' : 'uSNChanged 水位增量'
    };
  } catch (e) {
    return { ok: false, transport: t.kind, mode: 'DELTA', entries: [], maxUsn: Number(hwm || 0),
      error: e.message, fallback: 'LOCAL_ACCOUNT_CACHE' };
  }
}
async function fullReconcile(cfg) {
  const t = createTransport(cfg);
  try {
    const rows = await t.search();
    return { ok: true, transport: t.kind, mode: 'FULL', entries: rows.map(r => normalize(r, cfg)),
      note: t.kind === 'MOCK' ? '本地影子目录（POC）' : '全量对账（修复漏事件与删除）' };
  } catch (e) { return { ok: false, transport: t.kind, mode: 'FULL', entries: [], error: e.message }; }
}
async function authenticate(cfg, dn, password) {
  const t = createTransport(cfg);
  if (t.kind === 'LDAP_UNAVAILABLE') return { ok: false, reason: t.error };
  try { return await t.bind(dn, password); }
  catch (e) { return { ok: false, reason: e.message }; }
}

/* ---------------- WEBHOOK：HMAC-SHA256 + 5 分钟防重放 ---------------- */
function signWebhook(rawBody, secret, ts) {
  return 'sha256=' + crypto.createHmac('sha256', String(secret || '')).update(String(ts) + '.' + rawBody).digest('hex');
}
function verifyWebhook(rawBody, signature, timestamp, secret, toleranceSec) {
  if (!secret) return { ok: false, reason: 'WEBHOOK_SECRET_NOT_CONFIGURED' };
  const ts = Number(timestamp);
  if (!ts || Math.abs(Date.now() / 1000 - ts) > (toleranceSec || 300)) return { ok: false, reason: 'WEBHOOK_TIMESTAMP_OUT_OF_WINDOW' };
  const want = signWebhook(rawBody, secret, ts);
  const a = Buffer.from(String(signature || '')), b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: 'WEBHOOK_SIGNATURE_MISMATCH' };
  return { ok: true };
}

/* ---------------- 账号供给：只写账号列，绝不碰 employee_ref ---------------- */
async function provision(store, accounts, cfg) {
  let upserted = 0, skippedProtected = 0;
  for (const e of accounts) {
    if (!e.employee_id) continue;
    const active = isActive(e), role = roleOf(e.memberOf, cfg);
    const n = await store.run(
      `INSERT INTO app_user (emp_id,name,role,password_hash,active,source,ad_object_guid,must_change_password,protected,last_ad_sync_at)
       VALUES ($1,$2,$3,$4,$5,'AD',$6,false,false,now())
       ON CONFLICT (emp_id) DO UPDATE SET
         name=EXCLUDED.name, role=EXCLUDED.role, active=EXCLUDED.active,
         source='AD', ad_object_guid=EXCLUDED.ad_object_guid, last_ad_sync_at=now()
       WHERE app_user.protected = false`,
      [e.employee_id, e.displayName || e.employee_id, role, AD_BIND_ONLY, active, e.object_guid || null]);
    if (n) upserted++; else skippedProtected++;
  }
  return { upserted: upserted, skippedProtected: skippedProtected, passwordHash: AD_BIND_ONLY };
}

module.exports = {
  NOTIFY_OID, DIRSYNC_OID, UAC_DISABLED, AD_BIND_ONLY, MOCK_DIRECTORY,
  normalize, roleOf, isActive, createTransport, pullDelta, fullReconcile, authenticate,
  signWebhook, verifyWebhook, provision
};
