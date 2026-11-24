/* =============================================================================
 * 接口级 RBAC（I1 + v0.5）
 * 原型的「顶栏角色下拉」只是演示；生产所有 /api/* 请求必须带 Bearer token，
 * 且 token.role 必须与请求体 body.role 一致（避免前端切角色绕过 RACI）。
 * IT 主管虽然业务权限最高，也不开放五受控字段的直接编辑入口（API 层 403 + 审计）。
 *
 * v0.5：
 *   - 新增第 7 个角色「超级管理员」（配置域全权）。
 *   - 默认配置项 / AD 域控配置的写操作仅超管；IT 主管也返回 403（allow:false 规则）。
 *   - 首登受限令牌（SETUP）仅可改密与读配置，访问其他接口一律 SETUP_REQUIRED。
 *   - 超管不越过业务域：五受控字段等仍由 AssetAPI.handle 领域层裁决。
 * ============================================================================= */
'use strict';

const ROLES = ['超级管理员', '资产管理员', '盘点员', '场地管理员', '财务审批人', 'IT 主管', '使用人'];

// 配置域写操作：仅超级管理员（SERVICE 内部通道由第一条规则放行）
function isConfigWrite(method, path) {
  if (method === 'GET') return false;
  return /^\/api\/settings\/(defaults|ad|super-admin)(\/|$)/.test(path) ||
    /^\/api\/integrations\/ad\/(test|sync)(\/|$)/.test(path) ||
    /^\/api\/ops\/integrations\/ad\/(pull|reconcile|directory)(\/|$)/.test(path);
}

// 规则按顺序匹配，命中第一条即返回；未命中默认拒绝
const RULES = [
  // 系统内部通道（调度器 / 集成适配器 / 自检 / AD webhook）
  { role: 'SERVICE', test: (m, p) => p.indexOf('/api/ops/') === 0 || p.indexOf('/api/integrations/') === 0 || p === '/api/selftest', allow: true },
  // 首登受限令牌：只允许改密 + 读配置 + 健康检查
  { role: 'SETUP', test: (m, p) => p === '/api/auth/change-password' ||
      (m === 'GET' && (p.indexOf('/api/settings') === 0 || p === '/api/health' || p === '/api/auth/me')), allow: true },
  { role: 'SETUP', test: () => true, allow: false, reason: 'SETUP_REQUIRED：首登必须先完成改密才能访问其他接口' },
  // 超管配置写放行（必须排在下面的通配拒绝规则之前）
  { role: '超级管理员', test: (m, p) => isConfigWrite(m, p), allow: true },
  // 其余任何角色（含 IT 主管）都不得写默认配置 / AD 配置
  { role: '*', test: (m, p) => isConfigWrite(m, p), allow: false, reason: '默认配置项与 AD 域控配置仅「超级管理员」可修改' },
  // 全员可读
  { role: '*', test: (m, p) => m === 'GET' && (p.indexOf('/api/assets') === 0 || p === '/api/health' || p.indexOf('/api/bootstrap') === 0 || p.indexOf('/api/metrics') === 0 || p.indexOf('/api/settings') === 0 || p.indexOf('/api/integrations/ad/') === 0 ||
         p.indexOf('/api/integrations/logs') === 0), allow: true },
  // 财务审批人：只读 + 差异审批/导出
  { role: '财务审批人', test: (m, p) => m === 'GET' || (m === 'POST' && /\/api\/diffs\/[^/]+\/approve$/.test(p)) || p === '/api/diffs/export', allow: true },
  // 使用人：只读自己名下（数据过滤由 API 层）
  { role: '使用人', test: (m) => m === 'GET', allow: true },
  // 场地管理员：只读 + 场地责任人查看
  { role: '场地管理员', test: (m) => m === 'GET', allow: true },
  // 盘点员：任务包、回传、对账；不得审批、不得改配置
  { role: '盘点员', test: (m, p) => m === 'GET' ||
      (p.indexOf('/api/inventory/tasks') === 0 && /\/simulate$|\/upload$|\/reconcile$/.test(p)) ||
      p.indexOf('/api/ops/pda') === 0, allow: true },
  // 资产管理员：业务主流程（不含财务审批、不含系统配置保存）
  { role: '资产管理员', test: (m, p) => m === 'GET' ||
      (p.indexOf('/api/assets') === 0 || p.indexOf('/api/docs') === 0 || p.indexOf('/api/tags') === 0 ||
       p.indexOf('/api/inventory') === 0 || p.indexOf('/api/migration') === 0 ||
       p.indexOf('/api/diffs') === 0 || p.indexOf('/api/ops/') === 0 ||
       p === '/api/selftest'), allow: true },
  // 超级管理员：业务域也放行，但所有业务写仍经领域层（不可变项 / 受控字段不绕过）
  { role: '超级管理员', test: () => true, allow: true },
  // IT 主管：业务全部，但配置写已被上面的通配拒绝规则拦下
  { role: 'IT 主管', test: () => true, allow: true }
];

function authorize(role, method, path) {
  if (!role) return { ok: false, reason: '未认证：缺少 Bearer token' };
  for (const r of RULES) {
    if (r.role !== '*' && r.role !== role && r.role !== 'SERVICE') continue;
    if (r.role === 'SERVICE' && role !== 'SERVICE') continue;
    if (r.test(method, path)) {
      if (r.allow === false) return { ok: false, reason: r.reason || '角色「' + role + '」无权执行 ' + method + ' ' + path };
      return { ok: true, rule: r.role };
    }
  }
  return { ok: false, reason: '角色「' + role + '」无权执行 ' + method + ' ' + path };
}

// 写接口必须 token.role 与 body.role 一致（财务审批人尤其关键）
function consistentRole(body, role) {
  if (!body || typeof body !== 'object') return { ok: true };
  if (body.role && body.role !== role) return { ok: false, reason: 'body.role 与登录角色不一致：' + body.role + ' ≠ ' + role };
  return { ok: true };
}

module.exports = { ROLES, RULES, authorize, consistentRole, isConfigWrite };
