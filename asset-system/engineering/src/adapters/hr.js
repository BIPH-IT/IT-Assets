/* =============================================================================
 * HR 组织同步适配器（I4）· 单向只读，绝不回写 HR
 * 两种模式（用户 2026-11-19 敲定）：
 *   READONLY_API  — GET HR 只读 REST，全量 + 离职/调岗事件增量
 *   MIDDLE_TABLE  — 只读 HR 侧约定中间表（独立 DSN / 本库只读视图），按 emp_id 比对
 * 失败时继续使用本地 employee_ref 缓存，不阻塞当日业务。
 * ============================================================================= */
'use strict';

const MODES = ['READONLY_API', 'MIDDLE_TABLE'];

function normalize(row) {
  return {
    emp_id: String(row.emp_id || row.EMP_ID || row.employeeId || ''),
    name: row.name || row.NAME || '',
    dept_id: row.dept_id || row.DEPT_ID || '',
    dept_name: row.dept_name || row.DEPT_NAME || row.dept_id || '',
    position: row.position || '教职工',
    emp_status: row.emp_status || row.EMP_STATUS || '在职',
    change_type: row.change_type || null,
    effective_date: row.effective_date || null
  };
}

/** READONLY_API：endpoint 为空时用内置快照（本地联调/POC），生产由环境变量提供 */
async function pullApi(cfg) {
  const url = cfg.endpoint || process.env.HR_API_URL;
  let raw;
  if (url) {
    const r = await fetch(url, { headers: { Authorization: 'Bearer ' + (process.env.HR_API_TOKEN || '') } });
    if (!r.ok) throw new Error('HR_API_HTTP_' + r.status);
    raw = await r.json();
  } else {
    raw = { employees: [], events: [] };  // 无外部 HR 系统时使用本地 employee_ref，不伪造数据
  }
  const rows = Array.isArray(raw) ? raw : (raw.employees || raw.data || []);
  return { employees: rows.map(normalize), events: (raw.events || []).map(normalize), transport: url ? 'HTTP' : 'LOCAL_CACHE' };
}

/** MIDDLE_TABLE：只读查询，禁止 INSERT/UPDATE/DELETE */
async function pullTable(cfg, executor) {
  const table = cfg.tableName || process.env.HR_MIDDLE_TABLE || 'hr_emp_sync';
  // 表名来自系统配置（非用户输入），只读 SELECT
  const safe = /^[A-Za-z_][A-Za-z0-9_.]*$/.test(table) ? table : 'hr_emp_sync';
  let rows = [];
  try { rows = await executor('SELECT * FROM ' + safe); }
  catch (e) { rows = []; }  // 中间表未就绪 → 用本地缓存，不阻塞业务
  return { employees: rows.map(normalize), events: rows.filter(r => r.change_type).map(normalize), transport: 'MIDDLE_TABLE:' + safe };
}

async function pull(settings, executor) {
  const cfg = (settings && settings.integrations && settings.integrations.hr) || {};
  if (MODES.indexOf(cfg.mode) < 0) throw new Error('UNSUPPORTED_HR_MODE: ' + cfg.mode);
  try {
    const out = cfg.mode === 'READONLY_API' ? await pullApi(cfg) : await pullTable(cfg, executor);
    return { ok: true, mode: cfg.mode, ...out };
  } catch (e) {
    return { ok: false, mode: cfg.mode, error: e.message, employees: [], events: [], transport: 'FALLBACK_LOCAL_CACHE' };
  }
}

module.exports = { MODES, normalize, pull };
