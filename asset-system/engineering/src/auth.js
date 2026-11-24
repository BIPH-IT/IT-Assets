/* =============================================================================
 * 统一登录与令牌（I1 + v0.5）
 * 无状态 HMAC-SHA256 token：v1.<base64url(payload)>.<sig>
 *
 * v0.5 新增：
 *   1) 默认超级管理员 admin：LOCAL_BOOTSTRAP / protected=true / 首登强制改密。
 *      首登返回 setup=true 受限令牌，仅可访问改密与配置读取接口。
 *   2) AD 供给账号 password_hash 恒为 AD_BIND_ONLY$，登录走 LDAP Bind，
 *      绝不落地 AD 密码；AD 不可用时回退本地缓存不可用即拒绝（不静默放行）。
 *   3) 受保护账号不可停用 / 不可被其他角色改角色。
 *
 * 生产必须设置 AUTH_SECRET（>=32 字节）与 AUTH_STRICT=1，并改掉所有演示密码。
 * ============================================================================= */
'use strict';
const crypto = require('crypto');
const ad = require('./adapters/ad.js');

const SECRET = process.env.AUTH_SECRET || 'DEV_ONLY_CHANGE_ME_asset_system_2026';
const STRICT = process.env.AUTH_STRICT === '1';
const DEMO_PASSWORD = process.env.DEMO_PASSWORD || 'Asset@2026';
const SUPER_ADMIN_PASSWORD = process.env.SUPER_ADMIN_PASSWORD || 'Admin@2026';
const SUPER_ADMIN = { emp_id: 'admin', name: '默认超级管理员', role: '超级管理员' };
const DEFAULT_USERS = [
  { emp_id: 'EMP0001', name: '资产管理员', role: '资产管理员' },
  { emp_id: 'EMP0002', name: 'IT 主管', role: 'IT 主管' },
  { emp_id: 'EMP0003', name: '财务审批人', role: '财务审批人' },
  { emp_id: 'EMP0004', name: '盘点员', role: '盘点员' },
  { emp_id: 'EMP0100', name: '场地管理员', role: '场地管理员' },
  { emp_id: 'EMP0010', name: '使用人', role: '使用人' }
];

function hashPassword(pw, salt) {
  const s = salt || crypto.randomBytes(16).toString('hex');
  return 'scrypt$' + s + '$' + crypto.scryptSync(String(pw), s, 32).toString('hex');
}
function checkPassword(pw, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 3) return false;
  try {
    const calc = crypto.scryptSync(String(pw), parts[1], 32).toString('hex');
    const a = Buffer.from(calc, 'hex'), b = Buffer.from(parts[2], 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch (e) { return false; }
}
function b64(o) { return Buffer.from(JSON.stringify(o)).toString('base64url'); }
function sign(s) { return crypto.createHmac('sha256', SECRET).update(s).digest('base64url'); }

function issueToken(user, ttlSec, setup) {
  const payload = {
    sub: user.emp_id, name: user.name, role: user.role,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + (ttlSec || 8 * 3600)
  };
  if (setup) payload.setup = true;   // 首登受限令牌：仅可改密 + 读配置
  const body = b64(payload);
  return 'v1.' + body + '.' + sign(body);
}
function verifyToken(token) {
  const p = String(token || '').split('.');
  if (p.length !== 3 || p[0] !== 'v1') return { ok: false, reason: 'token 格式错误' };
  if (sign(p[1]) !== p[2]) return { ok: false, reason: 'token 签名校验失败' };
  let payload;
  try { payload = JSON.parse(Buffer.from(p[1], 'base64url').toString('utf8')); }
  catch (e) { return { ok: false, reason: 'token 内容损坏' }; }
  if (payload.exp < Math.floor(Date.now() / 1000)) return { ok: false, reason: 'token 已过期' };
  return { ok: true, payload: payload };
}

async function seedUsers(store) {
  for (const u of DEFAULT_USERS) {
    await store.run(
      'INSERT INTO app_user (emp_id,name,role,password_hash,source) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (emp_id) DO UPDATE SET name=EXCLUDED.name, role=EXCLUDED.role',
      [u.emp_id, u.name, u.role, hashPassword(DEMO_PASSWORD), 'LOCAL']);
  }
  // 引导超管：只补角色与保护位，绝不重置 must_change_password（已改密后重启不回退）
  await store.run(
    `INSERT INTO app_user (emp_id,name,role,password_hash,active,source,must_change_password,protected)
     VALUES ($1,$2,$3,$4,true,'LOCAL_BOOTSTRAP',true,true)
     ON CONFLICT (emp_id) DO UPDATE SET name=EXCLUDED.name, role=EXCLUDED.role,
       source='LOCAL_BOOTSTRAP', protected=true, active=true`,
    [SUPER_ADMIN.emp_id, SUPER_ADMIN.name, SUPER_ADMIN.role, hashPassword(SUPER_ADMIN_PASSWORD)]);
  return DEFAULT_USERS.length + 1;
}

async function readAdCfg(store) {
  try {
    const rows = await store.query("SELECT payload FROM system_state WHERE key='settings'");
    if (!rows.length) return null;
    const s = typeof rows[0].payload === 'string' ? JSON.parse(rows[0].payload) : rows[0].payload;
    return (s && s.identity && s.identity.ad) || null;
  } catch (e) { return null; }
}

async function login(store, empId, password, ip) {
  const rows = await store.query(
    'SELECT emp_id,name,role,password_hash,active,source,ad_object_guid,must_change_password,protected FROM app_user WHERE emp_id=$1',
    [String(empId || '')]);
  const u = rows.length ? rows[0] : null;
  let ok = false, authMode = 'LOCAL';
  if (u && u.active) {
    if (u.password_hash === ad.AD_BIND_ONLY) {
      // AD 账号：LDAP Bind 实时校验，不落盘密码
      authMode = 'AD_BIND';
      const cfg = await readAdCfg(store);
      const dn = cfg && cfg.server ? cfg.server.bindDN : '';
      const bind = await ad.authenticate(cfg || FALLBACK.adCfg(), dn || (u.ad_object_guid || u.emp_id), password);
      ok = !!bind.ok;
      if (!ok) await store.run('INSERT INTO auth_audit (emp_id,action,result,ip) VALUES ($1,$2,$3,$4)',
        [empId, 'AD_BIND', bind.reason || 'DENIED', ip || '']);
    } else {
      ok = checkPassword(password, u.password_hash);
    }
  }
  await store.run('INSERT INTO auth_audit (emp_id,action,result,ip) VALUES ($1,$2,$3,$4)',
    [empId, 'LOGIN', ok ? 'OK' : 'DENIED', ip || '']);
  if (!ok) return { status: 401, data: { error: true, message: '账号或密码错误，或账号已停用' } };
  if (STRICT && (password === DEMO_PASSWORD || password === SUPER_ADMIN_PASSWORD) && !process.env.AUTH_STRICT_ALLOW_DEMO) {
    await store.run('INSERT INTO auth_audit (emp_id,action,result,ip) VALUES ($1,$2,$3,$4)',
      [empId, 'LOGIN', 'DENIED_DEMO_PASSWORD', ip || '']);
    return { status: 403, data: { error: true, message: 'AUTH_STRICT=1：禁止使用演示 / 引导密码，请先改密' } };
  }
  const setup = !!u.must_change_password;
  const token = issueToken(u, 8 * 3600, setup);
  return {
    status: 200,
    data: {
      token: token, emp_id: u.emp_id, name: u.name, role: u.role,
      authMode: authMode, must_change_password: setup, setup: setup,
      'protected': !!u.protected, expires_in: 8 * 3600,
      scope: setup ? ['GET /api/settings/defaults', 'GET /api/settings/ad', 'GET /api/settings/super-admin', 'POST /api/auth/change-password']
        : (u.role === '超级管理员' ? 'ALL_DEFAULT_CONFIG + 业务域（经领域层）' : 'RBAC'),
      note: setup ? '首登受限令牌：请先调用 POST /api/auth/change-password 完成改密' : undefined
    }
  };
}

/** 改密：仅本地账号；AD 账号密码由域控管理，本系统不提供本地改密 */
async function changePassword(store, empId, oldPassword, newPassword, ip) {
  const rows = await store.query('SELECT emp_id,name,role,password_hash,source,must_change_password FROM app_user WHERE emp_id=$1', [String(empId || '')]);
  if (!rows.length) return { status: 404, data: { error: true, message: '账号不存在' } };
  const u = rows[0];
  if (u.password_hash === ad.AD_BIND_ONLY) {
    return { status: 422, data: { error: true, message: 'AD 域账号密码由域控管理，本系统不提供本地改密（passwordSync=false）' } };
  }
  if (!checkPassword(oldPassword, u.password_hash)) {
    await store.run('INSERT INTO auth_audit (emp_id,action,result,ip) VALUES ($1,$2,$3,$4)', [empId, 'CHANGE_PASSWORD', 'OLD_MISMATCH', ip || '']);
    return { status: 401, data: { error: true, message: '原密码不正确' } };
  }
  const pw = String(newPassword || '');
  if (pw.length < 10 || !/[a-z]/.test(pw) || !/[A-Z]/.test(pw) || !/\d/.test(pw) || !/[^A-Za-z0-9]/.test(pw)) {
    return { status: 422, data: { error: true, message: '新密码须 ≥10 位且包含大小写字母、数字与特殊符号' } };
  }
  if (pw === oldPassword || pw === DEMO_PASSWORD || pw === SUPER_ADMIN_PASSWORD) {
    return { status: 422, data: { error: true, message: '新密码不得与原密码或演示 / 引导密码相同' } };
  }
  await store.run('UPDATE app_user SET password_hash=$1, must_change_password=false WHERE emp_id=$2', [hashPassword(pw), empId]);
  await store.run('INSERT INTO auth_audit (emp_id,action,result,ip) VALUES ($1,$2,$3,$4)', [empId, 'CHANGE_PASSWORD', 'OK', ip || '']);
  const token = issueToken({ emp_id: u.emp_id, name: u.name, role: u.role }, 8 * 3600, false);
  return { status: 200, data: { changed: true, emp_id: u.emp_id, token: token, role: u.role,
    must_change_password: false, note: '已签发完整令牌；请丢弃首登受限令牌' } };
}

async function superAdminState(store) {
  const rows = await store.query("SELECT emp_id,name,role,active,protected,must_change_password,source FROM app_user WHERE emp_id='admin'");
  return rows.length ? rows[0] : null;
}

function fromHeader(headers) {
  const h = headers && (headers.authorization || headers.Authorization);
  if (!h) return null;
  return String(h).replace(/^Bearer\s+/i, '').trim();
}

// ad.authenticate 需要一个 cfg；无配置时用最小 MOCK 配置，保证 AD 账号不会因缺配置被误放行
const FALLBACK = { adCfg: () => ({ server: { transport: 'MOCK' }, filters: { userFilter: '(&(objectClass=user))' }, empIdSource: 'employeeID', roleMapping: [], roleFallback: '使用人' }) };

module.exports = {
  DEFAULT_USERS, SUPER_ADMIN, DEMO_PASSWORD, SUPER_ADMIN_PASSWORD,
  hashPassword, checkPassword, issueToken, verifyToken, seedUsers, login, changePassword,
  superAdminState, fromHeader
};
