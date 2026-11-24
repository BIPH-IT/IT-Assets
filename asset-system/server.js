/* =============================================================================
 * 资产管理系统 · 服务入口 v2.0（I1–I4 工程化）
 *
 *   node server.js                    原型模式：JSON 文件，零依赖，无鉴权（默认）
 *   node server.js --engine=pg       生产模式：PostgreSQL（本地 PGlite / 真实 PG）+ 事务 + RBAC
 *   node server.js --engine=pg --reset   重置 SQL 库为 2000 台种子数据
 *   node server.js --selftest        验收用例自检（不启动服务）
 *
 * 生产模式下仍直接调用未经修改的 AssetAPI.handle(db, ...)，业务规则零重写；
 * 一次写请求 = 一个 SQL 事务（load → handle → diff → commit）。
 * ============================================================================= */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const Core = require('./public/core.js');
const API = require('./public/api.js');

const ROOT = __dirname;
const PUB = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const DB_PATH = path.join(DATA_DIR, 'db.json');
const argv = process.argv.slice(2);
const portArg = argv.indexOf('--port');
const PORT = Number(portArg >= 0 ? argv[portArg + 1] : (process.env.PORT || 8765));
// 本机默认只绑回环地址；容器内必须显式设 HOST=0.0.0.0，否则 Nginx 无法跨容器访问
const HOST = process.env.HOST || '127.0.0.1';
const ENGINE = (argv.indexOf('--engine=pg') >= 0 || process.env.ENGINE === 'pg') ? 'pg' : 'json';
const RESET = argv.indexOf('--reset') >= 0;

if (argv.indexOf('--selftest') >= 0) {
  const r = API.selftest();
  console.log('=== 验收用例自检 ===');
  r.cases.forEach(c => console.log((c.pass ? '[PASS] ' : '[FAIL] ') + c.id + ' ' + c.name + ' -> ' + c.detail));
  console.log(`结果：${r.passed}/${r.total} 通过，${r.failed} 失败`);
  process.exit(r.failed ? 1 : 0);
}

let store = null, dbJson = null, ops = null, auth = null, rbac = null;
const { businessRollback, OptimisticLockError, AppendOnlyViolation } = require('./engineering/src/store.js');

async function initEngine() {
  if (ENGINE === 'pg') {
    const { Store } = require('./engineering/src/store.js');
    auth = require('./engineering/src/auth.js');
    rbac = require('./engineering/src/rbac.js');
    ops = require('./engineering/src/ops.js');
    store = await Store.create();
    const cnt = await store.query('SELECT count(*)::int AS n FROM asset');
    if (RESET || cnt[0].n === 0) {
      console.log('[init] 写入 2000 台种子数据到 SQL 引擎…');
      await store.replaceAll(Core.seed());
    }
    await auth.seedUsers(store);
    await ops.seedDevices(store);
    console.log('[init] PostgreSQL 引擎就绪：' + store.driver.kind + ' / ' + (store.schemaCreated ? '本次新建模式' : '复用已有模式'));
  } else {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(DB_PATH) || RESET) {
      dbJson = Core.seed();
      fs.writeFileSync(DB_PATH, JSON.stringify(dbJson));
      console.log('[init] 已生成种子数据：' + dbJson.assets.length + ' 台资产');
    } else {
      dbJson = Core.ensureSchema(JSON.parse(fs.readFileSync(DB_PATH, 'utf8')));
      fs.writeFileSync(DB_PATH, JSON.stringify(dbJson));
      console.log('[init] 载入已有数据：' + dbJson.assets.length + ' 台资产');
    }
  }
}
function persistJson() {
  try { fs.writeFileSync(DB_PATH, JSON.stringify(dbJson)); }
  catch (e) { console.error('[warn] 持久化失败：' + e.message); }
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

async function route(method, urlPath, search, body, headers, ip, raw) {
  const full = urlPath + (search || '');

  if (method === 'GET' && urlPath === '/api/health') {
    return { status: 200, data: { ok: true, engine: ENGINE, auth: ENGINE === 'pg', version: '2.1.0', pdaQty: 2,
      identity: 'AD 域控实时同步 + 默认超级管理员（v0.5）' } };
  }
  if (ENGINE === 'json') {
    if (urlPath === '/api/admin/reset' && method === 'POST') {
      dbJson = Core.seed(); persistJson();
      return { status: 200, data: { reset: true, assets: dbJson.assets.length } };
    }
    return API.handle(dbJson, method, full, body);
  }

  /* ---------------- 生产引擎：登录 / RBAC / 事务 ---------------- */
  if (method === 'POST' && urlPath === '/api/auth/login') {
    return auth.login(store, body.emp_id, body.password, ip);
  }
  // v0.5：首登强制改密（受限令牌即可调用，不要求完整权限）
  if (method === 'POST' && urlPath === '/api/auth/change-password') {
    const t = auth.verifyToken(auth.fromHeader(headers));
    if (!t.ok) return { status: 401, data: { error: true, message: t.reason } };
    return auth.changePassword(store, t.payload.sub, body.old_password, body.new_password, ip);
  }
  if (method === 'GET' && urlPath === '/api/auth/me') {
    const t = auth.verifyToken(auth.fromHeader(headers));
    return t.ok ? { status: 200, data: { emp_id: t.payload.sub, role: t.payload.role, name: t.payload.name, setup: !!t.payload.setup } }
      : { status: 401, data: { error: true, message: t.reason } };
  }

  /* v0.5：AD 变更 Webhook —— HMAC-SHA256 + 5 分钟时间戳防重放。
   * 验签通过以系统内部通道（SERVICE）身份进入领域层，不要求人机登录 token。 */
  let webhookService = false;
  if (method === 'POST' && urlPath === '/api/integrations/ad/events' && headers['x-ad-signature']) {
    const ad = require('./engineering/src/adapters/ad.js');
    const rows = await store.query("SELECT payload FROM system_state WHERE key='settings'");
    const cfg = rows.length ? (typeof rows[0].payload === 'string' ? JSON.parse(rows[0].payload) : rows[0].payload) : {};
    const adCfg = (cfg && cfg.identity && cfg.identity.ad) || {};
    const v = ad.verifyWebhook(raw || JSON.stringify(body), headers['x-ad-signature'],
      headers['x-ad-timestamp'], (adCfg.webhook || {}).secret, (adCfg.webhook || {}).timestampToleranceSec);
    if (!v.ok) {
      await store.run('INSERT INTO auth_audit (emp_id,action,result,ip) VALUES ($1,$2,$3,$4)',
        ['AD_WEBHOOK', 'SIGNATURE', v.reason, ip || '']);
      return { status: 401, data: { error: true, message: 'AD Webhook 验签失败：' + v.reason } };
    }
    webhookService = true;
  }

  const vt = auth.verifyToken(auth.fromHeader(headers));
  if (!webhookService && !vt.ok) return { status: 401, data: { error: true, message: vt.reason + '（演示账号见 README）' } };
  const role = webhookService ? 'SERVICE' : vt.payload.role;
  const actor = webhookService ? 'AD' : vt.payload.sub;
  const setupOnly = !webhookService && !!vt.payload.setup;

  // 系统内部通道：允许 body 里的 role 与 token 不一致（集成事件由系统账号发出）
  if (actor !== 'SERVICE' && actor !== 'AD') {
    const cz = rbac.consistentRole(body, role);
    if (!cz.ok) return { status: 403, data: { error: true, message: cz.reason } };
  }
  // 领域层二次防线：把登录角色注入写配置请求，非超管由 superAdminGuard 再拦一次
  if (rbac.isConfigWrite(method, urlPath) && !body.role && !webhookService) body.role = role;
  const az = rbac.authorize(setupOnly ? 'SETUP' : role, method, urlPath);
  if (!az.ok) return { status: 403, data: { error: true, message: az.reason } };
  if (method !== 'GET' && !body.actor) body.actor = actor;

  // 工程化端点（I2/I3/I4）直接操作 SQL 辅助表
  if (urlPath.indexOf('/api/ops/') === 0) {
    return ops.handle(store, method, full, body, { actor: actor, role: role, headers: headers });
  }
  if (urlPath === '/api/admin/reset' && method === 'POST') {
    await store.replaceAll(Core.seed());
    await auth.seedUsers(store);
    await ops.seedDevices(store);
    return { status: 200, data: { reset: true, assets: 2000, engine: 'pg' } };
  }

  const runDomain = async (tx) => {
    const db = await tx.load();
    const cap = tx.capture(db);
    const out = API.handle(db, method, full, body);
    if (out.status >= 400) throw businessRollback(out);
    if (method !== 'GET') await tx.commitDiff(cap, db);
    return out;
  };
  const out = method === 'GET' ? await store.read(runDomain) : await store.transaction(runDomain);
  // P0#3「财务审批人可指定」与 I1 RBAC 对齐：被指定的人必须持有财务审批人角色，
  // 否则前端按配置账号登录会得到不一致的 token.role（consistentRole 403）。
  if (method === 'PUT' && urlPath === '/api/settings/inventory' && out.status < 400) {
    const approver = body.financialApproverId || (body.settings && body.settings.financialApproverId);
    if (approver) await store.run("UPDATE app_user SET role='财务审批人' WHERE emp_id=$1 AND protected=false", [approver]);
  }
  // v0.5：超管状态合并真实 app_user 的引导态（首登改密标志不可由配置伪造）
  if (method === 'GET' && urlPath === '/api/settings/super-admin' && out.status < 400) {
    const sa = await auth.superAdminState(store);
    if (sa) Object.assign(out.data, {
      accountProtected: !!sa.protected, accountActive: !!sa.active,
      mustChangePassword: !!sa.must_change_password, source: sa.source
    });
  }
  return out;
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const urlPath = decodeURIComponent(u.pathname);
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Actor, X-AD-Signature, X-AD-Timestamp',
    'X-Engine': ENGINE,
    'X-Asset-Version': '2.1.0'
  };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }

  if (urlPath.indexOf('/api/') === 0) {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', async () => {
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch (e) { body = {}; }
      try {
        const out = await route(req.method, urlPath, u.search, body, req.headers, req.socket.remoteAddress, raw);
        if (ENGINE === 'json' && ['POST', 'PUT', 'DELETE'].indexOf(req.method) >= 0) persistJson();
        return send(res, out.status || 500, out.data || {}, cors);
      } catch (e) {
        console.error('[error] ' + req.method + ' ' + urlPath + ' -> ' + e.stack);
        let status = 500, message = e.message;
        if (e instanceof OptimisticLockError) { status = 409; message = '版本冲突（乐观锁）：' + e.pk + '，请刷新后重试'; }
        else if (e instanceof AppendOnlyViolation) { status = 409; message = '只追加表不允许修改或删除：' + message; }
        return send(res, status, { error: true, message: message }, cors);
      }
    });
    return;
  }

  let rel = urlPath === '/' ? '/index.html' : urlPath;
  const file = path.resolve(PUB, '.' + rel);
  if (!file.startsWith(PUB)) { res.writeHead(403, cors); return res.end('Forbidden'); }
  fs.readFile(file, (e, buf) => {
    if (e) { res.writeHead(404, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, cors)); return res.end('404 Not Found'); }
    res.writeHead(200, Object.assign({ 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' }, cors));
    res.end(buf);
  });
});

function send(res, status, data, cors) {
  res.writeHead(status, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, cors));
  res.end(JSON.stringify(data));
}

initEngine().then(() => {
  server.listen(PORT, HOST, () => {
    console.log('资产管理系统 v2.1 已启动： http://' + HOST + ':' + PORT + '  [engine=' + ENGINE + ']');
    console.log('健康检查： http://' + HOST + ':' + PORT + '/api/health');
    if (ENGINE === 'pg') {
      console.log('登录： POST /api/auth/login  {emp_id:"EMP0001", password:"Asset@2026"}');
      console.log('超管： POST /api/auth/login  {emp_id:"admin", password:"Admin@2026"} → 首登需 POST /api/auth/change-password');
    }
  });
}).catch(e => { console.error('[init FAILED] ' + e.stack); process.exit(1); });
