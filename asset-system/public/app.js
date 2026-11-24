/* 资产管理系统 · 前端（零框架）
 * 优先连接 Node 后端真实 REST；后端不可用时自动降级为浏览器本地模式，
 * 仍然调用同一份 AssetAPI.handle，领域逻辑完全一致。 */
(function () {
  'use strict';
  var $ = function (s) { return document.querySelector(s); };
  var state = {
    view: 'dashboard', mode: 'local', base: '', db: null, boot: null,
    role: '资产管理员', assets: { keyword: '', status: '', site: '', page: 1 },
    diffFilter: 'ALL', settings: {}, employees: [], siteOptions: [], locRows: [], locSiteFilter: '',
    migrationRows: null, migrationReport: null, migrationBatches: [], suspendSave: false,
    yamlText: null, yamlReport: null, treeBatches: [],
    // I1 工程化：生产引擎要求 Bearer token，按顶栏角色自动获取对应会话（演示账号）
    requireAuth: false, tokens: {}, engine: 'json'
  };
  var DEMO_PASSWORD = 'Asset@2026';
  // v0.5：默认超级管理员引导账号 admin（首登需改密，改密后本会话记住新密码）
  var ROLE_EMP = { '超级管理员': 'admin', '资产管理员': 'EMP0001', '盘点员': 'EMP0004', '场地管理员': 'EMP0100', '财务审批人': 'EMP0003', 'IT 主管': 'EMP0002', '使用人': 'EMP0010' };
  var ROLE_PW = { '超级管理员': 'Admin@2026' };
  function rolePassword(role) { return ROLE_PW[role] || DEMO_PASSWORD; }
  var ST_BADGE = { DRAFT: 'badge-muted', IN_STOCK: 'badge-blue', IN_USE: 'badge-green', IN_REPAIR: 'badge-amber', TRANSFERRING: 'badge-purple', LOST: 'badge-red', DISPOSED: 'badge-muted' };
  var ST_CN = { DRAFT: '草稿', IN_STOCK: '在库', IN_USE: '在用', IN_REPAIR: '维修中', TRANSFERRING: '调拨中', LOST: '待核销', DISPOSED: '已处置' };
  var SITE_CN = { IT_OFFICE: 'IT 办公室', WAREHOUSE: '仓库', CLASSROOM: '普通教室', TEACHER_DESK: '老师工位', DORM: '宿舍', LECTURE_HALL: '阶梯教室', GYM: '体育馆' };
  var LS_KEY = 'asset-system-db-v3'; // v3：8 项待确认（tags / integrations / tree / parallel / procurement）+ YAML 批次

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function fmt(n) { return Number(n || 0).toLocaleString('zh-CN'); }
  function num(n, d) { return (Math.round(Number(n) * 100) / 100).toFixed(d === undefined ? 1 : d); }
  function short(s, n) { s = String(s || ''); return s.length > n ? s.slice(0, n) + '…' : s; }
  function toast(msg, kind) {
    var t = $('#toast'); t.textContent = msg; t.className = 'toast show' + (kind ? ' ' + kind : '');
    clearTimeout(t._timer); t._timer = setTimeout(function () { t.className = 'toast'; }, 4200);
  }
  function modal(title, html) { $('#modalTitle').textContent = title; $('#modalBody').innerHTML = html; $('#modalMask').style.display = 'grid'; }
  function closeModal() { $('#modalMask').style.display = 'none'; }
  function badge(text, cls) { return '<span class="badge ' + (cls || 'badge-muted') + '">' + esc(text) + '</span>'; }
  function statusBadge(s) { return badge(ST_CN[s] || s, ST_BADGE[s] || 'badge-muted'); }
  function saveLocal() { if (state.suspendSave) return; try { localStorage.setItem(LS_KEY, JSON.stringify(state.db)); } catch (e) { /* 超限时保持内存态 */ } }
  function loadLocal() { try { var s = localStorage.getItem(LS_KEY); return s ? JSON.parse(s) : null; } catch (e) { return null; } }

  async function detect() {
    var candidates = [];
    if (/^https?:$/.test(location.protocol)) candidates.push(location.origin);
    candidates.push('http://127.0.0.1:8765');
    for (var i = 0; i < candidates.length; i++) {
      try {
        var r = await fetch(candidates[i] + '/api/health', { signal: AbortSignal.timeout(1500) });
        if (r.ok) {
          var j = await r.json();
          if (j && j.ok) {
            state.base = candidates[i]; state.requireAuth = !!j.auth; state.engine = j.engine || 'json';
            var badge = $('#authBadge');
            if (badge) badge.textContent = state.requireAuth ? 'PG 引擎 · RBAC' : '原型引擎';
            return 'api';
          }
        }
      } catch (e) { /* 尝试下一个 */ }
    }
    return 'local';
  }

  /* I1：生产引擎下按当前顶栏角色取得对应会话；本地降级模式不涉及鉴权 */
  async function ensureToken() {
    if (state.tokens[state.role]) return state.tokens[state.role];
    var manual = null; try { manual = localStorage.getItem('asset-token'); } catch (e) { }
    if (manual) { state.tokens[state.role] = manual; return manual; }
    var em = ROLE_EMP[state.role] || 'EMP0001';
    if (state.role === '财务审批人' && state.settings && state.settings.financialApproverId) em = state.settings.financialApproverId;
    try {
      var r = await fetch(state.base + '/api/auth/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ emp_id: em, password: rolePassword(state.role) })
      });
      var j = {}; try { j = await r.json(); } catch (e) { }
      if (r.ok && j.token) {
        state.tokens[state.role] = j.token;
        if (j.must_change_password) toast('超级管理员首登：受限令牌已签发，请先在「身份与默认配置」完成改密', 'warn');
        return j.token;
      }
      toast('登录失败：' + (j.message || r.status) + '（正式账号可在浏览器本地存储写入 asset-token）', 'bad');
    } catch (e) { toast('登录请求失败：' + e.message, 'bad'); }
    return null;
  }

  async function call(method, path, body) {
    body = body || {};
    if (method !== 'GET') {
      var em = ROLE_EMP[state.role] || 'EMP0001';
      // P0#3：切到「财务审批人」角色时，操作人跟随系统里指定的审批人，而非固定账号
      if (state.role === '财务审批人' && state.settings && state.settings.financialApproverId) em = state.settings.financialApproverId;
      body.actor = body.actor || em;
      body.role = body.role || state.role;
    }
    if (state.mode === 'api') {
      var headers = { 'Content-Type': 'application/json' };
      if (state.requireAuth) {
        var tk = await ensureToken();
        if (tk) headers.Authorization = 'Bearer ' + tk;
      }
      var r = await fetch(state.base + path, {
        method: method, headers: headers,
        body: method === 'GET' ? undefined : JSON.stringify(body)
      });
      var data = {}; try { data = await r.json(); } catch (e) { }
      return { status: r.status, data: data };
    }
    var out = AssetAPI.handle(state.db, method, path, body);
    if (method !== 'GET') saveLocal();
    return out;
  }
  function result(out, okMsg) {
    if (out.status >= 400) { toast('[' + out.status + '] ' + (out.data.message || '操作失败'), 'bad'); return false; }
    if (okMsg) toast(okMsg, 'good');
    return true;
  }

  /* ---------------- 初始化 ---------------- */
  async function init() {
    if (typeof AssetCore === 'undefined' || typeof AssetAPI === 'undefined') {
      $('#main').innerHTML = '<div class="empty">领域模块加载失败，请确认 core.js / api.js 与 index.html 在同一目录。</div>'; return;
    }
    state.mode = await detect();
    if (state.mode === 'local') { state.db = AssetCore.ensureSchema(loadLocal() || AssetCore.seed()); saveLocal(); }
    $('#modeBadge').className = 'badge ' + (state.mode === 'api' ? 'badge-green' : 'badge-amber');
    $('#modeBadge').textContent = state.mode === 'api' ? 'REST 后端已连接' : '本地预览模式（数据存本页）';
    state.boot = (await call('GET', '/api/bootstrap')).data;
    state.settings = state.boot.settings || {};
    var lr = (await call('GET', '/api/settings/locations')).data;
    state.employees = lr.employees || []; state.siteOptions = lr.sites || []; state.locRows = lr.rows || [];
    render();
  }

  function render() {
    document.querySelectorAll('.nav-item').forEach(function (n) { n.classList.toggle('active', n.dataset.view === state.view); });
    var views = { dashboard: viewDashboard, assets: viewAssets, docs: viewDocs, tags: viewTags, inventory: viewInventory, diffs: viewDiffs, metrics: viewMetrics, integration: viewIntegration, identity: viewIdentity, settings: viewSettings, migration: viewMigration, tree: viewTreeYaml };
    $('#main').innerHTML = '<div class="loading">加载中…</div>';
    (views[state.view] || viewDashboard)().catch(function (e) { $('#main').innerHTML = '<div class="empty">渲染失败：' + esc(e.message) + '</div>'; });
  }
  function head(title, desc, actions) {
    return '<div class="page-head"><div><h1 class="page-title">' + title + '</h1><div class="page-desc">' + desc + '</div></div><div class="page-actions">' + (actions || '') + '</div></div>';
  }

  /* ---------------- 概览 ---------------- */
  async function viewDashboard() {
    var b = (await call('GET', '/api/bootstrap')).data;
    var d = (await call('GET', '/api/docs')).data;
    var df = (await call('GET', '/api/diffs')).data;
    var statusRows = Object.keys(b.byStatus).map(function (k) {
      var v = b.byStatus[k];
      return '<div class="bar-row"><div class="bar-label">' + statusBadge(k) + '</div><div class="bar-track"><div class="bar-fill" style="width:' + (v / b.assets * 100) + '%"></div></div><div class="bar-num">' + fmt(v) + '</div></div>';
    }).join('');
    var siteRows = Object.keys(b.bySite).map(function (k) {
      var v = b.bySite[k];
      return '<div class="bar-row"><div class="bar-label">' + esc(SITE_CN[k] || k) + '</div><div class="bar-track"><div class="bar-fill" style="width:' + (v / Math.max.apply(null, Object.values(b.bySite)) * 100) + '%;background:#5b8def"></div></div><div class="bar-num">' + fmt(v) + '</div></div>';
    }).join('');
    var html = head('概览', '2000 台 IT 设备 · 7 类场地 · 年度离线全盘 · 门禁不对接',
      '<button class="btn btn-primary" data-action="go" data-arg="inventory">进入盘点作业</button>');
    html += '<div class="grid g4" style="margin-bottom:16px">' +
      stat('资产总数', fmt(b.assets), 'asset_code 唯一且永不复用', 'stat-accent') +
      stat('有效标签绑定', fmt(b.bound), '三码映射 · 换标不改账') +
      stat('场地节点', fmt(b.locations), '5 级场地树 · 双责任人') +
      stat('读取日志', fmt(b.readLogs), 'read_log 只追加 · 保留 ≥3 年') + '</div>';
    html += '<div class="grid g2">' +
      '<div class="card"><div class="card-title">状态分布 <span class="sub">状态机 7 态，仅单据可推进</span></div>' + statusRows + '</div>' +
      '<div class="card"><div class="card-title">场地分布 <span class="sub">公共场地按场地管理员追责</span></div>' + siteRows + '</div></div>';
    html += '<div class="grid g3">' +
      '<div class="card"><div class="card-title">待签收超期单据</div><div class="stat-value" style="color:var(--amber)">' + d.alerts.length + '</div><div class="hint">3 / 5 / 7 工作日三级升级；第 7 日冻结再次调拨并生成差异单</div></div>' +
      '<div class="card"><div class="card-title">待财务审批差异单</div><div class="stat-value" style="color:var(--red)">' + df.financePending + '</div><div class="hint">仅盘盈 / 盘亏 / 报废走财务审批；其余由资产管理员闭环</div></div>' +
      '<div class="card"><div class="card-title">盘点基准快照</div><div style="font-size:12px;word-break:break-all;color:var(--ink-2);margin-top:8px">' + esc(b.snapshotVersion || '尚未创建年度盘点计划') + '</div><div class="hint" style="margin-top:8px">T-3 冻结，snapshot_version 贯穿盘点单与差异单</div></div></div>';
    html += '<div class="note"><b>三条不可绕过的硬约束（已写成代码，可在「接口与自检」跑用例验证）</b><br>' +
      '① 五个受控字段 <span class="code-inline">location_id / custodian_id / user_id / status / epc_current</span> 不提供卡片直接编辑入口；' +
      '② 盘点采集与对账阶段 <b>asset 表零写入</b>，只有差异单审批通过才由状态机服务回写一次；' +
      '③ 资产编码、EPC、二维码三码解耦，换标只改映射表与黑名单。</div>';
    html += '<div class="note ok"><b>实施参数已全部敲定 ' + (b.decisions ? b.decisions.decided + '/' + b.decisions.total : '8/8') + '</b>：标签仅表面粘贴、HR 只读 API / 中间表双模式、ITSM 以 asset_code 为跨系统主键、' +
      '场地树支持 YAML 导入导出、离职归还阻断归 IT 资产管理员、新旧系统长期并行。I2 准入门槛：<b>' + esc(b.decisions ? b.decisions.i2Gate : 'I2 启动前') + '</b> 完成 PDA / 发卡器 / 打印机到位。</div>';
    $('#main').innerHTML = html;
  }
  function stat(label, value, foot, cls) {
    return '<div class="stat ' + (cls || '') + '"><div class="stat-label">' + label + '</div><div class="stat-value">' + value + '</div><div class="stat-foot">' + foot + '</div></div>';
  }

  /* ---------------- 资产台账 ---------------- */
  async function viewAssets() {
    var q = state.assets;
    var qs = '?page=' + q.page + '&size=15' + (q.keyword ? '&keyword=' + encodeURIComponent(q.keyword) : '') + (q.status ? '&status=' + q.status : '') + (q.site ? '&site=' + q.site : '');
    var r = (await call('GET', '/api/assets' + qs)).data;
    var opts = Object.keys(ST_CN).map(function (k) { return '<option value="' + k + '"' + (q.status === k ? ' selected' : '') + '>' + ST_CN[k] + '</option>'; }).join('');
    var sites = Object.keys(SITE_CN).map(function (k) { return '<option value="' + k + '"' + (q.site === k ? ' selected' : '') + '>' + SITE_CN[k] + '</option>'; }).join('');
    var rows = r.rows.map(function (a) {
      return '<tr><td class="mono"><strong>' + esc(a.asset_code) + '</strong></td><td>' + esc(a.category_name) + '</td><td>' + esc(a.brand + ' ' + a.model) + '</td>' +
        '<td>' + esc(short(a.location_path, 26)) + '</td><td class="mono">' + esc(a.custodian_id) + '</td><td>' + statusBadge(a.status) + '</td>' +
        '<td class="mono">' + esc(a.epc_current.slice(0, 12)) + '…</td>' +
        '<td><button class="btn btn-sm" data-action="assetDetail" data-arg="' + esc(a.asset_code) + '">详情</button></td></tr>';
    }).join('');
    var html = head('资产台账', 'L1 唯一主数据 · 约 30 字段 · 五个受控字段由单据写入',
      '<button class="btn" data-action="guardedDemo">验证写入白名单</button>');
    html += '<div class="card"><div class="toolbar">' +
      '<input class="input" id="kw" placeholder="搜索编码 / SN / EPC / 二维码 / 场地" value="' + esc(q.keyword) + '">' +
      '<select class="select" id="fStatus"><option value="">全部状态</option>' + opts + '</select>' +
      '<select class="select" id="fSite"><option value="">全部场地</option>' + sites + '</select>' +
      '<button class="btn btn-primary" data-action="assetSearch">查询</button>' +
      '<button class="btn" data-action="assetReset">清空</button>' +
      '<span class="hint" style="margin-left:auto">共 ' + fmt(r.total) + ' 台 · 第 ' + r.page + '/' + Math.max(1, Math.ceil(r.total / r.size)) + ' 页</span></div>' +
      '<div class="table-wrap"><table><thead><tr><th>资产编码</th><th>分类</th><th>品牌 / 型号</th><th>所在场地</th><th>责任人</th><th>状态</th><th>EPC</th><th>操作</th></tr></thead><tbody>' +
      (rows || '<tr><td colspan="8" class="empty">无匹配资产</td></tr>') + '</tbody></table></div>' +
      '<div class="btn-row" style="margin-top:12px"><button class="btn btn-sm" data-action="assetPage" data-arg="prev">上一页</button><button class="btn btn-sm" data-action="assetPage" data-arg="next">下一页</button></div></div>';
    html += '<div class="note warn"><b>字段写入白名单</b>：' + (state.boot.guardedFields || []).map(function (f) { return '<span class="code-inline">' + f + '</span>'; }).join(' ') +
      '<br>资产卡片只允许修改品牌、型号、保修期、金额等非受控字段；上面五个字段的变更必须由业务单据或标签映射服务发起并留审计。IT 主管也不例外的。</div>';
    $('#main').innerHTML = html;
  }

  async function assetDetail(code) {
    var r = await call('GET', '/api/assets/' + encodeURIComponent(code));
    if (!result(r)) return;
    var a = r.data.asset, g = r.data.guarded;
    function kv(k, label) {
      var lock = g.indexOf(k) >= 0 ? '<span class="lock">🔒 受控</span>' : '';
      return '<dt>' + label + lock + '</dt><dd class="mono">' + esc(k === 'location_id' ? a.location_path : a[k]) + '</dd>';
    }
    var fields = [['asset_code', '资产编码'], ['legacy_code', '旧二维码'], ['qr_code', '二维码'], ['epc_current', '当前 EPC'], ['sn', 'SN'], ['category_name', '分类'], ['brand', '品牌'], ['model', '型号'], ['location_id', '所在场地'], ['site_type', '场地类型'], ['custodian_id', '责任人'], ['user_id', '使用人'], ['status', '状态'], ['idle_flag', '闲置标记'], ['purchase_date', '采购日期'], ['warranty_end', '保修到期'], ['purchase_amount', '采购金额'], ['itsm_ci_id', 'ITSM CI'], ['version', '乐观锁版本']]
      .map(function (x) { return kv(x[0], x[1]); }).join('');
    var hist = (r.data.history || []).map(function (h) { return '<tr><td class="mono">' + esc(h.ref_doc_no) + '</td><td>' + esc(h.reason) + '</td><td class="mono">' + esc(h.old_epc) + '</td><td class="mono">' + esc(h.new_epc) + '</td></tr>'; }).join('');
    var body = '<div class="note">' + badge(ST_CN[a.status] || a.status, ST_BADGE[a.status]) + ' <b>' + esc(a.asset_code) + '</b> · ' + esc(a.category_name) + ' · ' + esc(a.brand + ' ' + a.model) + '<br>三个标识各自独立：资产编码是业务主键，EPC 是标签介质，二维码是人工兜底。</div>' +
      '<div class="card" style="margin:0 0 14px"><div class="card-title">资产卡片字段</div><dl class="kv">' + fields + '</dl></div>' +
      '<div class="card" style="margin:0 0 14px"><div class="card-title">非受控字段编辑（允许）</div><div class="form-grid">' +
      '<div class="field"><label>品牌</label><input class="input" id="edBrand" value="' + esc(a.brand) + '"></div>' +
      '<div class="field"><label>型号</label><input class="input" id="edModel" value="' + esc(a.model) + '"></div></div>' +
      '<div class="btn-row"><button class="btn btn-primary btn-sm" data-action="saveAsset" data-arg="' + esc(code) + '">保存</button>' +
      '<button class="btn btn-danger btn-sm" data-action="guardedDemo" data-arg="' + esc(code) + '">尝试直接改 location_id / status</button></div></div>' +
      '<div class="card" style="margin:0"><div class="card-title">换标历史 <span class="sub">tag_binding_history 只追加</span></div>' +
      '<div class="table-wrap"><table><thead><tr><th>单号</th><th>原因</th><th>旧 EPC</th><th>新 EPC</th></tr></thead><tbody>' + (hist || '<tr><td colspan="4" class="empty">暂无换标记录</td></tr>') + '</tbody></table></div></div>';
    modal('资产卡片 · ' + code, body);
  }

  /* ---------------- 单据中心 ---------------- */
  async function viewDocs() {
    var r = (await call('GET', '/api/docs')).data;
    var rows = r.rows.slice(0, 30).map(function (d) {
      return '<tr><td class="mono"><strong>' + esc(d.doc_no) + '</strong></td><td>' + esc(d.doc_type) + '</td><td class="mono">' + esc(d.asset_code) + '</td>' +
        '<td>' + esc(short(d.to_location, 24)) + '</td><td>' + (d.status === '待签收' ? badge('待签收', 'badge-amber') : d.status === '已签收' ? badge('已签收', 'badge-green') : badge(d.status, 'badge-blue')) + '</td>' +
        '<td class="mono">' + esc(String(d.due_at).slice(0, 10)) + '</td><td><button class="btn btn-sm" data-action="signDoc" data-arg="' + esc(d.doc_no) + '"' + (d.status !== '待签收' ? ' disabled' : '') + '>签收</button></td></tr>';
    }).join('');
    var alerts = r.alerts.slice(0, 8).map(function (x) { return '<div class="case fail"><div><div>' + esc(x.doc_no) + ' · 超期 ' + x.lateDays + ' 天 · <b>' + esc(x.level) + '</b></div><div class="case-detail">按 v0.2 升级条件自动上移，第 7 日冻结再次调拨并生成差异单</div></div></div>'; }).join('');
    var locOpts = '<option value="">不变更场地</option>';
    var html = head('单据中心', '入库 / 领用 / 调拨 / 归还 / 报修 / 报废 —— 唯一允许推进状态机的入口');
    html += '<div class="card"><div class="card-title">发起业务单据</div><div class="form-grid">' +
      '<div class="field"><label>单据类型</label><select class="select" id="dType"><option>调拨</option><option>入库</option><option>领用</option><option>归还</option><option>报修</option><option>报废</option></select></div>' +
      '<div class="field"><label>资产编码（入库时留空）</label><input class="input" id="dAsset" placeholder="IT-NB-26-00001"></div>' +
      '<div class="field"><label>入库分类</label><select class="select" id="dCat">' + (state.boot.categories || []).map(function (c) { return '<option value="' + c.code + '">' + esc(c.name) + '</option>'; }).join('') + '</select></div>' +
      '<div class="field"><label>备注 / 关联工单号</label><input class="input" id="dRef" placeholder="可留空"></div></div>' +
      '<div class="btn-row"><button class="btn btn-primary" data-action="createDoc">提交单据</button><span class="hint" style="align-self:center">状态转换非法时会被状态机拦截（如 已处置 → 调拨中）</span></div></div>';
    html += '<div class="card"><div class="card-title">超时升级清单 <span class="sub">3 / 5 / 7 工作日</span></div>' + (alerts || '<div class="empty">当前无超期单据</div>') + '</div>';
    html += '<div class="card"><div class="card-title">最近单据</div><div class="table-wrap"><table><thead><tr><th>单号</th><th>类型</th><th>资产编码</th><th>目标场地</th><th>状态</th><th>时限</th><th>操作</th></tr></thead><tbody>' + (rows || '<tr><td colspan="7" class="empty">暂无单据</td></tr>') + '</tbody></table></div></div>';
    html += '<div class="note"><b>状态机 7 态</b>：' + (state.boot.statusCn ? Object.keys(state.boot.statusCn).map(function (k) { return '<span class="pill">' + k + ' ' + state.boot.statusCn[k] + '</span>'; }).join('') : '') +
      '<br>签收时由单据服务写入 location_id / custodian_id / status，卡片页面无编辑入口。</div>';
    $('#main').innerHTML = html;
  }

  /* ---------------- 标签管理 ---------------- */
  async function viewTags() {
    var r = (await call('GET', '/api/tags')).data;
    var maps = r.rows.map(function (m) {
      return '<tr><td class="mono">' + esc(m.asset_code) + '</td><td class="mono">' + esc(m.epc) + '</td><td class="mono">' + esc(m.qr_code) + '</td><td>' + (m.status === 'BOUND' ? badge('有效绑定', 'badge-green') : badge('已解绑', 'badge-muted')) + '</td><td class="mono">' + esc(String(m.bound_at).slice(0, 10)) + '</td></tr>';
    }).join('');
    var blacks = r.blacklist.slice(-8).reverse().map(function (b) { return '<tr><td class="mono">' + esc(b.epc) + '</td><td>' + esc(b.reason) + '</td><td class="mono">' + esc(String(b.voided_at).slice(0, 16)) + '</td></tr>'; }).join('');
    var hist = r.history.slice(-8).reverse().map(function (h) { return '<tr><td class="mono">' + esc(h.asset_code) + '</td><td>' + esc(h.action) + '</td><td class="mono">' + esc(h.old_epc) + '</td><td class="mono">' + esc(h.new_epc) + '</td><td>' + esc(h.reason) + '</td></tr>'; }).join('');
    var html = head('标签管理', '三码映射 · UHF 抗金属标签 · 换标不改账',
      '<button class="btn" data-action="go" data-arg="integration">验证黑名单识读告警</button>');
    html += '<div class="grid g4" style="margin-bottom:16px">' + stat('映射记录', fmt(r.total), '一个资产当前仅一条有效绑定') + stat('作废 EPC', fmt(r.blacklist.length), '命中即告警，不计入实盘记录') + stat('换标历史', fmt(r.history.length), '只追加，不覆盖') + stat('标签形态', '3 组', '硬性 / 柔性抗金属 + 普通不干胶') + '</div>';
    html += '<div class="card"><div class="card-title">换标 / 补标作业</div>' +
      '<div class="form-grid"><div class="field"><label>资产编码</label><input class="input" id="tagAsset" placeholder="IT-NB-26-00001"></div>' +
      '<div class="field"><label>原因</label><select class="select" id="tagReason"><option>标签损坏</option><option>标签脱落</option><option>识读率不达标</option><option>标签型号更换</option></select></div></div>' +
      '<div class="btn-row"><button class="btn btn-primary" data-action="replaceTag">执行换标</button></div>' +
      '<div class="hint" style="margin-top:10px">换标后：旧映射置 UNBOUND、旧 EPC 入黑名单、绑定历史追加一条；<b>资产编码 / created_at / location_id / custodian_id / status 五个字段前后完全一致</b>，只有 epc_current 由映射服务写入。</div></div>';
    html += '<div class="card"><div class="card-title">三码映射（最近 40 条）</div><div class="table-wrap"><table><thead><tr><th>资产编码</th><th>EPC（96 bit）</th><th>二维码</th><th>绑定状态</th><th>绑定日期</th></tr></thead><tbody>' + maps + '</tbody></table></div></div>';
    html += '<div class="grid g2"><div class="card"><div class="card-title">EPC 黑名单</div><div class="table-wrap"><table><thead><tr><th>EPC</th><th>原因</th><th>作废时间</th></tr></thead><tbody>' + (blacks || '<tr><td colspan="3" class="empty">暂无</td></tr>') + '</tbody></table></div></div>' +
      '<div class="card"><div class="card-title">绑定历史</div><div class="table-wrap"><table><thead><tr><th>资产编码</th><th>动作</th><th>旧 EPC</th><th>新 EPC</th><th>原因</th></tr></thead><tbody>' + (hist || '<tr><td colspan="5" class="empty">暂无</td></tr>') + '</tbody></table></div></div></div>';
    html += '<div class="note"><b>EPC 96 bit 自定义分段</b>：<span class="code-inline">A0(Header) | 01(Domain) | TagType | Serial 64bit | 00(Reserved)</span>；TagType 01/02/03 区分硬性抗金属 / 柔性抗金属 / 普通标签，便于按形态统计可读率。不用 SGTIN-96（资产不是零售商品）。标签只存 ID，不写 User Memory。</div>';
    $('#main').innerHTML = html;
  }

  /* ---------------- 盘点作业 ---------------- */
  async function viewInventory() {
    var t = (await call('GET', '/api/inventory/tasks')).data;
    var rec = (await call('GET', '/api/inventory/records')).data;
    var plans = t.plans || [];
    var done = plans.length ? 1 : 0, uploaded = t.rows.filter(function (x) { return x.uploaded_at; }).length;
    var reconciled = t.rows.filter(function (x) { return x.reconciled; }).length;
    var cur = !plans.length ? 0 : reconciled > 0 ? 4 : uploaded > 0 ? 3 : 2;
    var step = function (i, label) { return '<div class="step ' + (i < cur ? 'done' : i === cur ? 'current' : '') + '"><span class="n">' + (i + 1) + '</span>' + label + '</div>'; };
    var rows = t.rows.slice(0, 25).map(function (x) {
      return '<tr><td class="mono"><strong>' + esc(x.task_no) + '</strong></td><td>' + esc(short(x.location_path, 30)) + '</td><td>' + fmt(x.expected_count) + '</td>' +
        '<td>' + (x.reconciled ? badge('已对账', 'badge-green') : x.uploaded_at ? badge('已回传', 'badge-blue') : badge(x.status, 'badge-muted')) + '</td>' +
        '<td>' + (x.lastUploadStat ? '<span class="hint">入账 ' + x.lastUploadStat.accepted + ' / 幂等 ' + x.lastUploadStat.dedupHits + ' / 去抖 ' + x.lastUploadStat.debounceHits + '</span>' : '—') + '</td>' +
        '<td><div class="btn-row">' +
        '<button class="btn btn-sm" data-action="viewPackage" data-arg="' + esc(x.task_no) + '">任务包</button>' +
        '<button class="btn btn-sm" data-action="simUpload" data-arg="' + esc(x.task_no) + '">模拟识读上传</button>' +
        '<button class="btn btn-sm" data-action="reconcile" data-arg="' + esc(x.task_no) + '"' + (!x.uploaded_at || x.reconciled ? ' disabled' : '') + '>对账</button></div></td></tr>';
    }).join('');
    var recRows = rec.rows.slice(0, 12).map(function (x) {
      var m = { read: ['正常', 'badge-green'], missing: ['盘亏(有账无物)', 'badge-red'], position_diff: ['位置不符', 'badge-amber'], owner_diff: ['责任人不符', 'badge-purple'] };
      return '<tr><td class="mono">' + esc(x.asset_code) + '</td><td>' + badge(m[x.result][0], m[x.result][1]) + '</td><td class="mono">' + esc(x.task_no) + '</td><td>' + esc(short(x.remark, 30)) + '</td></tr>';
    }).join('');
    var html = head('盘点作业', '年度离线全盘 · T-3 冻结快照 → 任务包 → 群读 → 回传 → 对账 → 审批回写',
      '<button class="btn btn-primary" data-action="createPlan">创建年度盘点计划</button>' +
      (t.rows.length ? '<button class="btn" data-action="batchUpload">批量模拟全部场地回传</button>' : ''));
    html += '<div class="steps">' + step(0, '冻结基准快照') + step(1, '下发任务包') + step(2, '离线群读 / 补传') + step(3, '对账生成实盘记录') + step(4, '差异审批后回写') + '</div>';
    html += '<div class="note warn"><b>两道闸门</b>：① 步骤 1–6 全程只读，采集数据只生成 <span class="code-inline">physical_count_record</span>，不允许写 asset 表；② 只有差异单审批通过后，才由状态机服务以 version 乐观锁回写一次。' +
      (plans.length ? '<br>当前快照 <span class="code-inline">' + esc(plans[0].snapshot_version) + '</span>，覆盖 ' + fmt(plans[0].expected_count) + ' 台 / ' + plans[0].task_count + ' 个盘点单元，覆盖率 100%。' : '') +
      '<br><b>P0#3 当前配置</b>：年度窗口 <span class="code-inline">' + esc(state.settings.windowStart || '未指定') + ' ~ ' + esc(state.settings.windowEnd || '未指定') + '</span>，财务审批人 <b>' + esc(empName(state.settings.financialApproverId)) + '</b>' +
      (state.settings.approverDelegateId ? '，代理 ' + esc(empName(state.settings.approverDelegateId)) : '') + '，季度抽盘 ' + esc(state.settings.quarterSampleRate) + '%（在「系统配置」可改，改后对下一次新建计划生效）。</div>';
    html += '<div class="grid g4" style="margin-bottom:16px">' + stat('盘点单元', fmt(t.rows.length), '按场地树切分，每台仅落入一个单元') + stat('已回传单元', fmt(uploaded), '断点续传 + 幂等键 + 3 秒去抖') + stat('已对账单元', fmt(reconciled), '生成实盘记录与差异单') + stat('实盘记录', fmt(rec.total), '只读视图来源') + '</div>';
    html += '<div class="card"><div class="card-title">盘点任务 <span class="sub">任务包不含金额 / 姓名 / 任何门禁字段</span></div>' +
      '<div class="table-wrap"><table><thead><tr><th>任务号</th><th>场地</th><th>应盘</th><th>状态</th><th>回传统计</th><th>操作</th></tr></thead><tbody>' +
      (rows || '<tr><td colspan="6" class="empty">尚未创建年度盘点计划，点击右上角「创建年度盘点计划」开始</td></tr>') + '</tbody></table></div>' +
      (t.rows.length > 25 ? '<div class="hint" style="margin-top:10px">仅显示前 25 个单元，共 ' + t.rows.length + ' 个</div>' : '') + '</div>';
    html += '<div class="grid g2"><div class="card"><div class="card-title">最近实盘记录</div><div class="table-wrap"><table><thead><tr><th>资产编码</th><th>结果</th><th>任务号</th><th>备注</th></tr></thead><tbody>' + (recRows || '<tr><td colspan="4" class="empty">暂无实盘记录</td></tr>') + '</tbody></table></div></div>' +
      '<div class="card"><div class="card-title">异常注入验证（UC-13 / UC-14）</div>' +
      '<div class="hint" style="margin-bottom:12px">用第一个任务包模拟两类 PDA 异常，验证服务端拒绝作业。</div><div class="btn-row">' +
      '<button class="btn btn-danger btn-sm" data-action="tamperUpload">篡改 checksum 后上传</button>' +
      '<button class="btn btn-danger btn-sm" data-action="clockUpload">PDA 时钟偏差 6 分钟</button></div>' +
      '<div class="hint" style="margin-top:14px"><b>任务包字段</b>：packageId / snapshotVersion / location / expectedCount / items(assetCode, epc, qrCode) / blacklistEpc / debounceWindowMs=3000 / checksum。<br>回传包带 deviceId、uploadBatchId、readLogs、manualMarks、signedBy、clientTime；服务端返回 receipts 后 PDA 才清除本地记录。</div></div></div>';
    $('#main').innerHTML = html;
  }

  /* ---------------- 差异审批 ---------------- */
  async function viewDiffs() {
    var r = (await call('GET', '/api/diffs')).data;
    var list = r.rows.filter(function (d) { return state.diffFilter === 'ALL' || (state.diffFilter === 'PENDING' ? d.approval_status === 'PENDING' : d.approver_role === '财务审批人'); });
    var rows = list.slice(0, 60).map(function (d) {
      var fin = d.approver_role === '财务审批人';
      var cls = ['盘盈', '盘亏', '报废'].indexOf(d.diff_type) >= 0 ? 'badge-red' : d.diff_type === '待查' ? 'badge-purple' : 'badge-amber';
      var st = d.approval_status === 'APPROVED' ? badge('已通过', 'badge-green') : d.approval_status === 'REJECTED' ? badge('已驳回', 'badge-muted') : badge('待审批', 'badge-amber');
      return '<tr><td class="mono"><strong>' + esc(d.diff_no) + '</strong></td><td>' + badge(d.diff_type, cls) + '</td><td class="mono">' + esc(d.asset_code) + '</td>' +
        '<td>' + esc(short(d.reason, 22)) + '</td><td>' + (fin ? badge('财务审批人', 'badge-red') : badge('资产管理员', 'badge-blue')) + '</td><td>' + st + '</td>' +
        '<td>' + (d.approval_status === 'PENDING' ? '<div class="btn-row"><button class="btn btn-sm btn-primary" data-action="approve" data-arg="' + esc(d.diff_no) + '">通过</button><button class="btn btn-sm btn-danger" data-action="reject" data-arg="' + esc(d.diff_no) + '">驳回</button></div>' : '<span class="hint">' + esc(short(d.writeback_effect || d.comment || '—', 26)) + '</span>') + '</td></tr>';
    }).join('');
    var html = head('差异审批', '六分类差异单 · 仅盘盈 / 盘亏 / 报废走财务审批 · 审批通过才回写台账',
      '<select class="select" id="diffFilter"><option value="ALL">全部差异单</option><option value="PENDING"' + (state.diffFilter === 'PENDING' ? ' selected' : '') + '>待审批</option><option value="FIN"' + (state.diffFilter === 'FIN' ? ' selected' : '') + '>财务审批</option></select>' +
      '<button class="btn" data-action="exportDiffs">导出审批清单</button>');
    html += '<div class="note warn"><b>当前角色：' + esc(state.role) + '</b>；<b>P0#3 指定财务审批人：' + esc(empName(state.settings.financialApproverId)) + '</b>' +
      (state.settings.approverDelegateId ? '（代理 ' + esc(empName(state.settings.approverDelegateId)) + '）' : '') +
      '。财务类差异单只有该指定人或其代理人可审批，其他人返回 403——人选在「系统配置」里改，且已生成单据沿用生成时的审批人（口径冻结）。驳回必须填写原因，否则被拦截（UC-10）。<br>审批通过后以 <span class="code-inline">diff_no + version</span> 为幂等键只回写一次，连点第二次返回 409。</div>';
    html += '<div class="grid g3" style="margin-bottom:16px">' + stat('差异单总数', fmt(r.total), '按六分类判定规则生成') + stat('待财务审批', fmt(r.financePending), '5 工作日超时升级财务负责人') + stat('已闭环', fmt(r.rows.filter(function (d) { return d.approval_status !== 'PENDING'; }).length), '差异单未关闭不得关闭年度盘点单') + '</div>';
    html += '<div class="card"><div class="card-title">差异单列表</div><div class="table-wrap"><table><thead><tr><th>单号</th><th>类型</th><th>资产编码</th><th>原因</th><th>审批角色</th><th>状态</th><th>操作</th></tr></thead><tbody>' + (rows || '<tr><td colspan="7" class="empty">暂无差异单，请先在「盘点作业」完成回传与对账</td></tr>') + '</tbody></table></div>' +
      (list.length > 60 ? '<div class="hint" style="margin-top:10px">仅显示前 60 条，共 ' + list.length + ' 条</div>' : '') + '</div>';
    html += '<div class="note"><b>六分类处置</b>：盘盈（财务审批后补建卡片 DRAFT→IN_STOCK）、盘亏（LOST→核销→DISPOSED）、位置不符（经调拨单更新 location_id）、责任人不符（经变更单更新 custodian_id）、标签不可读（走换标，<b>不改台账</b>）、待查（挂起 3 工作日指定复核人）。</div>';
    $('#main').innerHTML = html;
  }

  /* ---------------- 指标看板 ---------------- */
  async function viewMetrics() {
    var r = (await call('GET', '/api/metrics')).data;
    var cards = r.metrics.map(function (m) {
      var val = m.value === 0 && m.code === 'MATCH_RATE' ? '—' : num(m.value, m.unit === '%' ? 1 : 1);
      var target = m.target === null ? '监控项 · 不设目标' : '目标 ≤ ' + m.target + m.unit + (m.code === 'MATCH_RATE' || m.code === 'READABILITY' || m.code === 'COVERAGE' || m.code === 'RETURN_CLOSE' ? '（≥）' : '');
      return '<div class="metric ' + (m.assess ? '' : 'observe') + '"><div class="metric-flag">' + (m.assess ? badge('基线年考核', 'badge-green') : badge('观测 / 次年起', 'badge-muted')) + '</div>' +
        '<div class="metric-name">' + esc(m.name) + '</div><div class="metric-value">' + val + '<small>' + m.unit + '</small></div>' +
        '<div class="hint">' + esc(target) + '</div>' +
        '<div class="metric-meta">周期：' + esc(m.period) + '<br>取数：' + esc(m.source) + '<br>责任人：' + esc(m.owner) + '</div></div>';
    }).join('');
    var html = head('指标看板', '12 项指标 · 全部从 read_log 与单据表自动取数 · 无人工填报入口');
    html += '<div class="note ok"><b>' + esc(r.note) + '</b><br>基线年只考核盘点覆盖率、标签可读率、离职归还闭环率三项（取数稳定）；账实相符率、盘亏率等结果指标从第二年起启用，避免拿基线当考核逼出假数据。当前 read_log ' + fmt(r.readLogCount) + ' 条，金属资产占比 ' + num(r.metalRatio, 1) + '%。</div>';
    html += '<div class="grid g3">' + cards + '</div>';
    html += '<div class="card" style="margin-top:16px"><div class="card-title">明确不做的指标（无数据源，上线即停更）</div><ul class="inline-list">' +
      '<li>资产利用率 —— 缺开机 / 使用日志</li><li>实时定位准确率 —— 本期无固定读写器</li><li>折旧率 / 资产净值 —— 不接财务</li><li>门禁联动相关指标 —— 门禁不对接</li></ul></div>';
    $('#main').innerHTML = html;
  }

  /* ---------------- 接口与自检 ---------------- */
  async function viewIntegration() {
    var lg = (await call('GET', '/api/integrations/logs')).data;
    var au = (await call('GET', '/api/audit')).data;
    var reports = (await call('GET', '/api/reports')).data;
    var auditRows = au.rows.slice(0, 14).map(function (a) { return '<tr><td class="mono">' + esc(String(a.at).slice(11, 19)) + '</td><td>' + esc(a.action) + '</td><td class="mono">' + esc(a.target) + '</td><td>' + esc(short(a.detail, 46)) + '</td></tr>'; }).join('');
    var html = head('接口与自检', 'HR 单向 / ITSM 双向 / 门禁零接口 · 验收用例一键自检');
    html += '<div class="grid g3">' +
      '<div class="card"><div class="card-title">HR 离职事件 <span class="sub">单向</span></div><div class="hint" style="margin-bottom:12px">每日 02:00 全量 + 离职/调岗事件增量；以 event_id 幂等。连续点三次，只应生成一份归还清单（UC-07）。</div>' +
      '<div class="btn-row"><button class="btn btn-primary btn-sm" data-action="hrEvent">推送离职事件 ×3</button></div>' +
      '<div class="hint" style="margin-top:12px">已收事件 ' + lg.hrEvents.length + ' 条 · 归还清单 ' + lg.returnOrders.length + ' 份</div></div>' +
      '<div class="card"><div class="card-title">ITSM 工单事件 <span class="sub">双向</span></div><div class="hint" style="margin-bottom:12px">跨系统以 asset_code 为准。仅「报修 新建→已解决」触发 IN_REPAIR→IN_USE，其余状态不改台账。</div>' +
      '<div class="btn-row"><button class="btn btn-primary btn-sm" data-action="itsmEvent">推送已解决事件</button></div>' +
      '<div class="hint" style="margin-top:12px">已收事件 ' + lg.itsmEvents.length + ' 条 · 失败进死信可按工单号重放</div></div>' +
      '<div class="card"><div class="card-title">门禁检索 <span class="sub">UC-11</span></div><div class="hint" style="margin-bottom:12px">全库检索门禁相关表 / 字段 / 接口 / 定时任务，结果必须全部为空。</div>' +
      '<div class="btn-row"><button class="btn btn-sm" data-action="accessCheck">执行检索</button></div>' +
      '<div class="hint" style="margin-top:12px">门禁不对接（2026-11-18 决策）：无接口、无事件 schema、无表字段、无定时任务。</div></div></div>';
    html += '<div class="card"><div class="card-title">验收用例自检 <span class="sub">在隔离的临时数据集上执行，不污染主数据</span></div>' +
      '<div class="btn-row" style="margin-bottom:14px"><button class="btn btn-primary" data-action="selftest">运行全部用例</button></div><div id="selftestBox"><div class="hint">共 17 条：UC-01/02/04/07/08/09/10/11/13/14（基线）+ UC-15/16/17（3 项 P0）+ UC-18~22（8 项待确认）。</div></div></div>';
    html += '<div class="grid g2"><div class="card"><div class="card-title">最近审计日志 <span class="sub">共 ' + fmt(au.total) + ' 条</span></div><div class="table-wrap"><table><thead><tr><th>时间</th><th>动作</th><th>对象</th><th>说明</th></tr></thead><tbody>' + (auditRows || '<tr><td colspan="4" class="empty">暂无</td></tr>') + '</tbody></table></div></div>' +
      '<div class="card"><div class="card-title">报表与清单（12 张）</div><div>' + reports.map(function (x) { return '<span class="pill" style="margin:3px 4px 3px 0;display:inline-block">' + esc(x) + '</span>'; }).join('') + '</div>' +
      '<div class="hint" style="margin-top:12px">《年度盘盈盘亏审批清单》导出 Excel / PDF 交财务，无接口、无凭证、无折旧计算。看板只读，可下钻到单据与 read_log。</div></div></div>';
    html += '<div class="note"><b>接口契约</b>：所有跨系统事件带全局唯一 event_id，接收方幂等；时间戳 ISO 8601 带时区；不共享数据库、不直连对方表；接口带版本号 <span class="code-inline">/v1/...</span>。HR 同步失败 3 次退避重试后告警，不阻塞当日业务（用本地 employee_ref 缓存）。</div>';
    $('#main').innerHTML = html;
  }

  /* ---------------- v0.5：身份与默认配置（AD 域控 + 超级管理员） ---------------- */
  function cfgControl(it, editable) {
    var dis = editable ? '' : ' disabled';
    var attr = 'data-cfg="' + esc(it.key) + '" data-type="' + esc(it.type) + '"' + (it.secret ? ' data-secret="1"' : '') + dis;
    if (it.immutable) return '<span class="code-inline">' + esc(String(it.value)) + '</span> ' + badge('业务不变量 · 只读', 'badge-muted');
    if (it.type === 'enum') {
      return '<select class="select" ' + attr + '>' + (it.enums || []).map(function (o) {
        return '<option value="' + esc(o) + '"' + (String(it.value) === o ? ' selected' : '') + '>' + esc(o) + '</option>';
      }).join('') + '</select>';
    }
    if (it.type === 'boolean') {
      return '<select class="select" ' + attr + '><option value="true"' + (it.value === true ? ' selected' : '') + '>true</option>' +
        '<option value="false"' + (it.value === false ? ' selected' : '') + '>false</option></select>';
    }
    if (it.type === 'array') {
      return '<textarea class="input" rows="3" ' + attr + ' style="font-family:monospace;font-size:12px">' + esc(JSON.stringify(it.value || [], null, 2)) + '</textarea>';
    }
    var t = it.type === 'number' ? 'number' : (it.type === 'date' ? 'date' : (it.secret ? 'password' : 'text'));
    return '<input class="input" type="' + t + '" ' + attr + ' value="' + esc(it.value == null ? '' : it.value) + '"' +
      (it.type === 'number' && it.min !== null ? ' min="' + it.min + '" max="' + it.max + '"' : '') + '>';
  }
  function parseCfgValue(el) {
    var type = el.dataset.type, raw = el.value;
    if (type === 'number') return Number(raw);
    if (type === 'boolean') return raw === 'true';
    if (type === 'array') { var v = JSON.parse(raw); if (!Array.isArray(v)) throw new Error('须为数组'); return v; }
    return raw;
  }
  async function viewIdentity() {
    var adRes = (await call('GET', '/api/settings/ad')).data;
    var st = (await call('GET', '/api/integrations/ad/status')).data;
    var reg = (await call('GET', '/api/settings/defaults')).data;
    var sa = (await call('GET', '/api/settings/super-admin')).data;
    var logs = (await call('GET', '/api/settings/config-logs')).data;
    var accts = (await call('GET', '/api/integrations/ad/accounts')).data;
    var ad = adRes.ad || {}, cfg = ad.server || {}, modes = adRes.modes || [], isSA = state.role === '超级管理员';
    var saName = sa.name || '默认超级管理员';

    var html = head('身份与默认配置', 'AD 域控账号实时同步 · 默认超级管理员可配置全部默认配置项（v0.5）',
      '<button class="btn" data-action="go" data-arg="integration">接口与自检</button>');
    html += '<div class="grid g4" style="margin-bottom:16px">' +
      stat('同步方式', esc(ad.syncMode || '—'), (modes.find(function (m) { return m.code === ad.syncMode; }) || {}).name || '变更通知 / Webhook / 增量', 'stat-accent') +
      stat('连接状态', badge(esc(st.connectionState || '—'), st.connectionState === 'CONNECTED' ? 'badge-green' : 'badge-amber'),
        esc(cfg.transport || 'MOCK') + ' · ' + esc(cfg.host || '本地影子目录')) +
      stat('端到端延迟', st.lagMs == null ? '—' : (st.lagMs / 1000).toFixed(2) + ' s', '目标 P95 ≤ ' + esc(ad.realtimeSlaSec || 5) + ' s；HWM ' + esc(st.usnHighWater)) +
      stat('默认配置项', reg.total + ' 项 / ' + reg.groups.length + ' 组', '可写 ' + sa.writableConfigKeys + ' 项 · 密钥脱敏') + '</div>';

    /* 超管引导账号 */
    html += '<div class="card"><div class="card-title">默认超级管理员 <span class="sub">配置域全权 · 业务域仍走领域层</span></div>' +
      '<div class="grid g3" style="margin-bottom:12px">' +
      stat('引导账号', esc(sa.empId || 'admin'), esc(saName) + ' · ' + esc(sa.role || '超级管理员')) +
      stat('账号状态', badge(sa.accountProtected === false ? '未受保护' : '受保护', sa.accountProtected === false ? 'badge-red' : 'badge-green'),
        '首登强制改密：' + (sa.mustChangePassword === false ? '已完成' : '待完成')) +
      stat('密码来源', esc(sa.passwordSource || 'ENV:SUPER_ADMIN_PASSWORD'), 'AD 账号密码不落盘，登录走 LDAP Bind') + '</div>' +
      '<div class="note ' + (isSA ? '' : 'warn') + '">' + (isSA
        ? '当前角色为超级管理员，可编辑本页全部可写配置项；不可变项（标签粘贴方式、asset_code 主键、并行期只读、I2 门槛、禁止回写 AD）仍只读。'
        : '当前角色「' + esc(state.role) + '」只读。保存配置需切换到<b>超级管理员</b>角色（生产引擎由 RBAC 返回 403 双重拦截）。') + '</div>' +
      '<div class="btn-row" style="margin-top:10px">' +
      '<button class="btn" data-action="openSuperAdminPwd"' + (isSA ? '' : ' disabled') + '>修改超级管理员密码</button>' +
      '<span class="hint">首登必须改密；受限令牌只能读取配置与调用改密接口</span></div></div>';

    /* AD 服务器与同步方式 */
    var modeOpts = modes.map(function (m) {
      return '<option value="' + esc(m.code) + '"' + (ad.syncMode === m.code ? ' selected' : '') + '>' + esc(m.code) + ' · ' + esc(m.name) + '</option>';
    }).join('');
    html += '<div class="card"><div class="card-title">AD 域控服务器与同步方式 <span class="sub">超管可配 · 单向只读 · 绝不回写域控</span></div>' +
      '<div class="form-grid">' +
      '<div class="field"><label>连接传输</label><select class="select" id="adTransport">' +
      ['MOCK', 'LDAPS', 'STARTTLS', 'LDAP'].map(function (t) { return '<option value="' + t + '"' + (cfg.transport === t ? ' selected' : '') + '>' + t + '</option>'; }).join('') + '</select></div>' +
      '<div class="field"><label>域控服务器地址（FQDN）</label><input class="input" id="adHost" value="' + esc(cfg.host || '') + '" placeholder="dc.school.edu.cn"></div>' +
      '<div class="field"><label>端口</label><input class="input" type="number" id="adPort" value="' + esc(cfg.port || 636) + '"></div>' +
      '<div class="field"><label>Base DN</label><input class="input" id="adBaseDN" value="' + esc(cfg.baseDN || '') + '" placeholder="DC=school,DC=edu,DC=cn"></div>' +
      '<div class="field"><label>只读绑定账号 DN</label><input class="input" id="adBindDN" value="' + esc(cfg.bindDN || '') + '" placeholder="CN=svc-asset,OU=Service,DC=school,DC=edu,DC=cn"></div>' +
      '<div class="field"><label>绑定密码（掩码）</label><input class="input" type="password" id="adBindPwd" value="******"></div>' +
      '<div class="field"><label>NetBIOS 域名</label><input class="input" id="adDomain" value="' + esc(cfg.domain || '') + '"></div>' +
      '<div class="field"><label>校验证书</label><select class="select" id="adTlsVerify"><option value="true"' + (cfg.tlsVerify !== false ? ' selected' : '') + '>true（生产强制）</option><option value="false"' + (cfg.tlsVerify === false ? ' selected' : '') + '>false</option></select></div>' +
      '<div class="field"><label>同步方式（实时链路）</label><select class="select" id="adSyncMode">' + modeOpts + '</select></div>' +
      '<div class="field"><label>增量轮询间隔（秒）</label><input class="input" type="number" min="10" max="300" id="adPoll" value="' + esc(ad.pollIntervalSec || 30) + '"></div>' +
      '<div class="field"><label>实时性目标（秒）</label><input class="input" type="number" min="1" max="300" id="adSla" value="' + esc(ad.realtimeSlaSec || 5) + '"></div>' +
      '<div class="field"><label>工号来源属性</label><select class="select" id="adEmpSrc">' +
      ['employeeID', 'sAMAccountName'].map(function (t) { return '<option value="' + t + '"' + (ad.empIdSource === t ? ' selected' : '') + '>' + t + '</option>'; }).join('') + '</select></div></div>' +
      '<div class="btn-row"><button class="btn btn-primary" data-action="saveAdConfig"' + (isSA ? '' : ' disabled') + '>保存 AD 配置</button>' +
      '<button class="btn" data-action="adTest">连接测试</button>' +
      '<button class="btn" data-action="adSyncNow">执行一次同步</button>' +
      '<button class="btn" data-action="adPushEvent">模拟实时变更推送</button></div>' +
      '<div class="note warn" style="margin-top:12px"><b>数据边界</b>：AD 只写账号列（app_user / ad_account），HR 只写组织列（employee_ref），互不覆盖；' +
      'AD 账号 <span class="code-inline">password_hash=AD_BIND_ONLY$</span>，登录走 LDAP Bind，密码不落盘；域控账号被删除/禁用时本地只做<b>软停用</b>，不物理删除、不触发 HR 离职归还。' +
      '实时链路：NOTIFY 变更通知控件 <span class="code-inline">1.2.840.113556.1.4.528</span> / WEBHOOK HMAC 签名 / DELTA_POLL 水位追赶，夜间全量对账兜底。</div></div>';

    /* 同步状态 */
    var logRows = (st.logs || []).slice(0, 8).map(function (l) {
      return '<tr><td class="mono">' + esc(l.batch_no) + '</td><td>' + esc(l.mode) + '</td><td>' + esc(l.transport) + '</td><td>' + esc(l.rows) + '</td>' +
        '<td>' + esc(l.added) + ' / ' + esc(l.changed) + ' / ' + esc(l.unmatched) + '</td><td class="mono">' + esc(String(l.finished_at).slice(0, 16)) + '</td></tr>';
    }).join('');
    html += '<div class="card"><div class="card-title">AD 同步状态 <span class="sub">水位 / 延迟 / 账号投影 / 批次日志</span></div>' +
      '<div class="grid g4" style="margin-bottom:12px">' +
      stat('uSNChanged 水位', esc(st.usnHighWater || 0), '乱序旧事件丢弃 ' + esc(st.eventsStale || 0) + ' 条') +
      stat('账号投影', esc(st.accounts || 0) + ' 条', '启用 ' + esc(st.activeAccounts || 0) + ' 条 / 事件 ' + esc(st.events || 0) + ' 条') +
      stat('未匹配工号', esc((st.unmatchedEmpIds || []).length) + ' 个', 'AD 有、HR 无 → 告警，不自动建人员') +
      stat('禁止回写 / 密码同步', badge('false / false', 'badge-green'), '只读绑定账号，最小权限') + '</div>' +
      '<div class="table-wrap"><table><thead><tr><th>批次</th><th>模式</th><th>传输</th><th>条目</th><th>新增/变更/未匹配</th><th>完成时间</th></tr></thead><tbody>' +
      (logRows || '<tr><td colspan="6" class="empty">尚无同步批次，点击「执行一次同步」</td></tr>') + '</tbody></table></div>' +
      '<div class="hint" style="margin-top:10px">最近事件时间 ' + esc(st.lastEventAt || '—') + '；连接失败 ' + esc(st.consecutiveFailures || 0) + ' 次' +
      (st.degradedTo ? '，已降级至 ' + esc(st.degradedTo) : '') + '；AD 账号明细 ' + esc(accts.total || 0) + ' 行。</div></div>';

    /* 默认配置项注册表 */
    var groupHtml = reg.groups.map(function (g) {
      var rows = reg.items.filter(function (i) { return i.group === g.name; }).map(function (i) {
        return '<tr><td>' + esc(i.label) + (i.secret ? ' ' + badge('密钥', 'badge-purple') : '') + '</td>' +
          '<td class="mono" style="font-size:11px">' + esc(i.key) + '</td>' +
          '<td>' + cfgControl(i, isSA) + '</td>' +
          '<td>' + (i.immutable ? badge('只读', 'badge-muted') : badge('超管可写', 'badge-green')) + '</td>' +
          '<td class="hint">' + esc(i.appliesTo) + '</td></tr>';
      }).join('');
      return '<div class="card" style="margin-bottom:10px"><div class="card-title">' + esc(g.name) +
        ' <span class="sub">' + g.total + ' 项 · 可写 ' + g.editable + ' · 不可变 ' + g.immutable + '</span></div>' +
        '<div class="table-wrap"><table><thead><tr><th style="width:190px">配置项</th><th style="width:260px">键</th><th style="width:270px">值</th><th>权限</th><th>生效范围</th></tr></thead><tbody>' + rows + '</tbody></table></div></div>';
    }).join('');
    html += '<div class="card"><div class="card-title">默认配置项注册表 <span class="sub">' + reg.total + ' 项 / ' + reg.groups.length + ' 组 · 全量预校验 + 失败整批回滚 + 留痕</span></div>' +
      '<div class="note">' + esc(reg.note) + '<br>' + esc(reg.immutableReason) + '</div>' +
      '<div class="btn-row" style="margin:12px 0"><button class="btn btn-primary" data-action="saveDefaults"' + (isSA ? '' : ' disabled') + '>保存已修改的默认配置</button>' +
      '<span class="hint">仅提交有变更的项；密钥保持 ****** 表示不修改；不可变项不提交</span></div>' + groupHtml + '</div>';

    /* 配置变更日志 */
    var clRows = (logs.rows || []).slice(0, 10).map(function (l) {
      return '<tr><td class="mono">' + esc(l.key) + '</td><td>' + esc(JSON.stringify(l.before)) + '</td><td>' + esc(JSON.stringify(l.after)) + '</td>' +
        '<td>' + esc(l.actor) + '</td><td class="mono">' + esc(String(l.at).slice(0, 16)) + '</td></tr>';
    }).join('');
    html += '<div class="card"><div class="card-title">配置变更日志 <span class="sub">只追加 · 密钥脱敏 · 共 ' + esc(logs.total || 0) + ' 条</span></div>' +
      '<div class="table-wrap"><table><thead><tr><th>配置项</th><th>变更前</th><th>变更后</th><th>操作人</th><th>时间</th></tr></thead><tbody>' +
      (clRows || '<tr><td colspan="5" class="empty">尚无配置变更</td></tr>') + '</tbody></table></div></div>';

    $('#main').innerHTML = html;
  }

  /* ---------------- 系统配置（P0#2 / P0#3） ---------------- */
  function empOptions(selected, allowEmpty) {
    return (allowEmpty ? '<option value="">无（不指定代理人）</option>' : '') + state.employees.map(function (e) {
      return '<option value="' + esc(e.emp_id) + '"' + (selected === e.emp_id ? ' selected' : '') + '>' + esc(e.name) + ' · ' + esc(e.emp_id) + '</option>';
    }).join('');
  }
  function empName(id) {
    var e = state.employees.find(function (x) { return x.emp_id === id; });
    return e ? e.name + '（' + id + '）' : (id || '未指定');
  }

  async function viewSettings() {
    var boot = (await call('GET', '/api/bootstrap')).data;
    var cfg = (await call('GET', '/api/settings')).data;
    var rd = (await call('GET', '/api/settings/readiness')).data;
    var lr = (await call('GET', '/api/settings/locations' + (state.locSiteFilter ? '?site=' + encodeURIComponent(state.locSiteFilter) : ''))).data;
    state.employees = lr.employees; state.settings = cfg.inventory;
    var inv = cfg.inventory, cu = boot.custodian || {};
    var siteOpts = '<option value="">全部场地类型</option>' + lr.sites.map(function (s) {
      return '<option value="' + esc(s.key) + '"' + (state.locSiteFilter === s.key ? ' selected' : '') + '>' + esc(s.name) + '</option>';
    }).join('');
    var rows = lr.rows.slice(0, 20).map(function (l) {
      return '<tr><td>' + esc(short(l.location_path, 34)) + '</td><td class="mono">' + esc(l.room_code || '—') + '</td><td>' + esc(SITE_CN[l.site_key] || l.site_key) + '</td><td>' + l.asset_count + '</td>' +
        '<td>' + esc(l.custodian_name) + '</td><td>' + (l.custodian_source === 'ASSIGNED' ? badge('已指定', 'badge-green') : badge('IT 默认', 'badge-muted')) + '</td>' +
        '<td><button class="btn btn-sm btn-primary" data-action="openAssign" data-arg="' + l.location_id + '">指定…</button></td></tr>';
    }).join('');
    var hist = cfg.custodian.assignments.slice(0, 6).map(function (x) {
      return '<tr><td>' + esc(short(x.location_path, 30)) + '</td><td>' + esc(empName(x.from_custodian_id)) + '</td><td>' + esc(empName(x.to_custodian_id)) + '</td><td>' + x.asset_count + '</td><td class="mono">' + esc(x.doc_no || '—') + '</td><td class="mono">' + esc(String(x.assigned_at).slice(0, 16)) + '</td></tr>';
    }).join('');

    var html = head('系统配置', '3 项 P0 已敲定 · 场地管理员、盘点窗口、财务审批人全部可指定',
      '<button class="btn" data-action="go" data-arg="migration">前往存量台账迁移</button>');
    html += '<div class="grid g3" style="margin-bottom:16px">' +
      stat('P0#1 存量台账', badge('可完整导出 · 旧码唯一', 'badge-green'), '编码策略：唯一旧码沿用为 asset_code', 'stat-accent') +
      stat('P0#2 场地管理员', ((cu.total || 0) - (cu.assigned || 0)) + ' IT 默认 / ' + (cu.assigned || 0) + ' 已指定', '当前统一由 IT 承担，可按场地或类型改派') +
      stat('P0#3 盘点窗口', esc(inv.windowStart) + ' ~ ' + esc(inv.windowEnd), '财务审批人：' + esc(empName(inv.financialApproverId))) + '</div>';

    html += '<div class="card"><div class="card-title">年度盘点参数 <span class="sub">P0#3 · 不写死在流程里</span></div>' +
      '<div class="form-grid">' +
      '<div class="field"><label>年度盘点计划号</label><input class="input" id="setPlanNo" value="' + esc(inv.planNo) + '"></div>' +
      '<div class="field"><label>盘点窗口开始</label><input class="input" type="date" id="setWindowStart" value="' + esc(inv.windowStart) + '"></div>' +
      '<div class="field"><label>盘点窗口结束</label><input class="input" type="date" id="setWindowEnd" value="' + esc(inv.windowEnd) + '"></div>' +
      '<div class="field"><label>财务审批人</label><select class="select" id="setApprover">' + empOptions(inv.financialApproverId, false) + '</select></div>' +
      '<div class="field"><label>审批代理人（休假/缺席）</label><select class="select" id="setDelegate">' + empOptions(inv.approverDelegateId || '', true) + '</select></div>' +
      '<div class="field"><label>季度抽盘比例（%）</label><input class="input" type="number" min="5" max="50" id="setRate" value="' + esc(inv.quarterSampleRate) + '"></div>' +
      '<div class="field"><label>财务审批时限（工作日）</label><input class="input" type="number" min="1" max="20" id="setDays" value="' + esc(inv.financialApprovalDays) + '"></div></div>' +
      '<div class="btn-row"><button class="btn btn-primary" data-action="saveSettings">保存配置</button></div>' +
      '<div class="note" style="margin:12px 0 0">窗口与审批人写入 <b>新建的年度盘点计划、任务包与差异单</b>；财务类差异单只有指定审批人或其代理人可审批。' +
      '修改配置对<b>下一次新建计划</b>生效，已生成单据保持其生成时的审批人（口径冻结，v0.3 §3.2）。</div></div>';

    html += '<div class="card"><div class="card-title">场地管理员指定 <span class="sub">P0#2 · 教室/阶梯教室/体育馆/宿舍当前均为 IT</span></div>' +
      '<div class="toolbar">' +
      '<select class="select" id="locSiteFilter">' + siteOpts + '</select>' +
      '<select class="select" id="bulkPerson" style="min-width:170px">' + empOptions('', false) + '</select>' +
      '<label class="hint" style="display:flex;align-items:center;gap:5px"><input type="checkbox" id="bulkApply" checked> 同步更新该场地现有资产</label>' +
      '<button class="btn btn-primary" data-action="assignByType">按场地类型批量指定</button>' +
      '<span class="hint" style="margin-left:auto">共 ' + lr.total + ' 个场地，显示前 20 个</span></div>' +
      '<div class="table-wrap"><table><thead><tr><th>场地</th><th>房间编号</th><th>类型</th><th>资产数</th><th>当前责任人</th><th>来源</th><th>指定为</th></tr></thead><tbody>' +
      (rows || '<tr><td colspan="7" class="empty">无匹配场地</td></tr>') + '</tbody></table></div>' +
      '<div class="hint" style="margin-top:10px">改派会生成「责任人变更单」，由单据服务写入 custodian_id 并留审计；不开放卡片直接编辑。个人场地仍保留「使用人」字段用于 HR 离职归还。</div></div>';

    html += '<div class="card"><div class="card-title">最近改派记录</div><div class="table-wrap"><table><thead><tr><th>场地</th><th>原责任人</th><th>新责任人</th><th>同步资产</th><th>变更单</th><th>时间</th></tr></thead><tbody>' +
      (hist || '<tr><td colspan="6" class="empty">尚无改派记录</td></tr>') + '</tbody></table></div></div>';

    /* --- 8 项待确认全部敲定后的实施参数 --- */
    var hr = cfg.integrations.hr, it = cfg.integrations.itsm, tg = cfg.tags,
        rb = cfg.returnBlocking, pr = cfg.parallelRun, pc = cfg.procurement, tr = cfg.locationTree;
    var decRows = rd.rows.map(function (x) {
      return '<tr><td>' + x.id + '</td><td>' + esc(x.item) + '</td><td>' + esc(x.decision) + '</td><td class="mono">' + esc(x.verify) + '</td></tr>';
    }).join('');
    var profRows = tg.profiles.map(function (p) {
      return '<tr><td>' + esc(p.shape) + '</td><td>' + esc(p.model) + '</td><td>' + badge('仅背胶粘贴', 'badge-green') + '</td><td>' + p.poc_samples + '</td><td>' + esc(p.note) + '</td></tr>';
    }).join('');
    html += '<div class="card"><div class="card-title">实施参数 · 8 项待确认全部敲定 <span class="sub">2026-11-19 · 可在界面调整，不必改代码</span></div>' +
      '<div class="grid g3" style="margin-bottom:14px">' +
      stat('已敲定 / 总数', rd.decided + ' / ' + rd.total, '剩余待确认 ' + rd.pending + ' 项') +
      stat('I2 准入门槛', esc(pc.gate), esc(pc.devices.join(' / ')), 'stat-accent') +
      stat('场地树', 'YAML 导入导出', tr.levels + ' 级 · 房间编号可复用') + '</div>' +
      '<div class="table-wrap"><table><thead><tr><th>#</th><th>事项</th><th>敲定结论</th><th>验证</th></tr></thead><tbody>' + decRows + '</tbody></table></div>' +
      '<div class="form-grid" style="margin-top:14px">' +
      '<div class="field"><label>HR 同步方式（可切换）</label><select class="select" id="hrModeSelect">' +
      '<option value="READONLY_API"' + (hr.mode === 'READONLY_API' ? ' selected' : '') + '>只读 REST API</option>' +
      '<option value="MIDDLE_TABLE"' + (hr.mode === 'MIDDLE_TABLE' ? ' selected' : '') + '>HR 中间表（只读）</option></select></div>' +
      '<div class="field"><label>API 地址 / 中间表名</label><input class="input" id="hrEndpoint" value="' + esc(hr.mode === 'MIDDLE_TABLE' ? hr.middleTable.tableName : hr.readonlyApi.endpoint) + '"></div>' +
      '<div class="field"><label>PDA 数量（建议 2–4 台）</label><input class="input" type="number" min="2" max="4" id="pdaQty" value="' + esc(pc.pdaQty || '') + '" placeholder="采购时确定"></div>' +
      '<div class="field"><label>设备到位状态</label><select class="select" id="procStatus">' +
      '<option value="PENDING"' + (pc.status !== 'ARRIVED' ? ' selected' : '') + '>未到位（I2 不可启动）</option>' +
      '<option value="ARRIVED"' + (pc.status === 'ARRIVED' ? ' selected' : '') + '>已到位（I2 可启动）</option></select></div></div>' +
      '<div class="btn-row"><button class="btn btn-primary" data-action="saveIntegrations">保存并按当前模式模拟同步</button>' +
      '<button class="btn" data-action="go" data-arg="tree">场地树 YAML 导入导出</button>' +
      '<button class="btn btn-danger" data-action="mountCheck">验证禁止打孔 / 螺丝</button></div>' +
      '<div class="note" style="margin-top:12px">ITSM 侧<b>无 CI 库</b>，跨系统主键固定 <span class="code-inline">' + esc(it.primaryKey) + '</span>，事件里带 CI ID 也会被忽略；' +
      '离职归还阻断归 <b>' + esc(rb.ownerRole) + '</b>，HR 只作事件源；原二维码系统 <b>' + esc(pr.access) + '</b> 由 ' + esc(pr.maintainer) + ' 维护，' +
      '<b>' + (pr.longTermParallel ? '长期并行、无固定下线时点' : '按固定时点下线') + '</b>，上线窗口不与学年 / 学期排期对齐。</div></div>';
    html += '<div class="card"><div class="card-title">标签形态适配表 <span class="sub">仅表面粘贴 · 90% 金属资产仍以抗金属标签为主</span></div>' +
      '<div class="table-wrap"><table><thead><tr><th>资产形态</th><th>标签选型</th><th>固定方式</th><th>POC 样本</th><th>说明</th></tr></thead><tbody>' + profRows + '</tbody></table></div>' +
      '<div class="note warn" style="margin-top:12px"><b>硬性约束</b>：禁止打孔 / 螺丝 / 扎带（涉及设备保修）。POC 除分组可读率 ≥99% 外，还须加测<b>粘贴位置、曲面贴合与脱落率</b>；不通过不得批量采购。</div></div>';
    $('#main').innerHTML = html;
  }

  /* ---------------- 存量台账迁移（P0#1） ---------------- */
  function reportHtml(rep) {
    if (!rep) return '<div class="hint">尚未校验。先生成示例存量台账，再执行校验。</div>';
    var issues = '';
    if (rep.duplicates && rep.duplicates.length) issues += '<div class="case fail"><div>重复旧码 ' + rep.duplicates.length + ' 个：' + esc(rep.duplicates.slice(0, 5).join('、')) + '</div></div>';
    if (rep.missing && rep.missing.length) issues += '<div class="case fail"><div>必填字段缺失 ' + rep.missing.length + ' 行（示例行号 ' + rep.missing.slice(0, 3).map(function (x) { return x.line; }).join('、') + '）</div></div>';
    if (rep.invalidRefs && rep.invalidRefs.length) issues += '<div class="case fail"><div>引用无效 ' + rep.invalidRefs.length + ' 处</div></div>';
    if (rep.conflicts && rep.conflicts.length) issues += '<div class="case fail"><div>与现有编码冲突 ' + rep.conflicts.length + ' 个</div></div>';
    return '<div class="grid g4" style="margin-bottom:12px">' +
      stat('导出行数', fmt(rep.total), '来自现有二维码系统') +
      stat('完整率', rep.completeness + '%', '门槛 100%') +
      stat('唯一旧码', fmt(rep.uniqueCodes), '重复数须为 0') +
      stat('结论', rep.go ? badge('GO 可导入', 'badge-green') : badge('NO-GO 禁止', 'badge-red'), 'Go/No-Go 门槛（v0.4 阶段 1）') + '</div>' +
      (rep.go ? '<div class="note ok">校验通过，可执行编码对齐导入。</div>' : '<div class="note warn">校验未通过，按 v0.4 五阶段门槛<b>禁止进入下一阶段</b>。</div>') + issues;
  }
  async function viewMigration() {
    var tpl = (await call('GET', '/api/migration/template')).data;
    var bt = (await call('GET', '/api/migration/batches')).data;
    var mig = (await call('GET', '/api/bootstrap')).data.migration || {};
    var rows = state.migrationRows, rep = state.migrationReport;
    var csv = rows ? tpl.fields.join(',') + '\n' + rows.slice(0, 5).map(function (r) {
      return tpl.fields.map(function (f) { return r[f] == null ? '' : r[f]; }).join(',');
    }).join('\n') + '\n…（共 ' + rows.length + ' 行）' : '尚未生成。点击「生成示例存量台账」模拟从现有二维码系统完整导出。';
    var batches = bt.rows.map(function (b) {
      return '<tr><td class="mono">' + esc(b.batch_id) + '</td><td>' + fmt(b.total) + '</td><td>' + fmt(b.changed) + '</td><td>' + fmt(b.skipped) + '</td><td>' + b.completeness + '%</td><td class="mono">' + esc(b.checksum) + '</td><td class="mono">' + esc(String(b.imported_at).slice(0, 16)) + '</td></tr>';
    }).join('');
    var samples = bt.rows.length && bt.rows[0].samples ? bt.rows[0].samples.map(function (s) {
      return '<tr><td class="mono">' + esc(s.before) + '</td><td class="mono">' + esc(s.after) + '</td><td class="mono">' + esc(s.legacy_code) + '</td><td class="mono">' + esc(s.qr_code_unchanged) + '</td></tr>';
    }).join('') : '';

    var html = head('存量台账迁移', 'P0#1 已确认可完整导出、旧码唯一 · 阶段 1 校验 → 阶段 2 编码对齐',
      '<button class="btn" data-action="go" data-arg="settings">返回系统配置</button>');
    html += '<div class="note ok"><b>已敲定前提</b>：现有二维码台账可完整导出、编码唯一。按 v0.4 阶段 2，<b>唯一旧码直接沿用为 asset_code</b>，旧码同时写入 legacy_code 留痕；二维码标签保留原值不重新发码，双模兜底不断链。' +
      '<br>当前策略：<span class="code-inline">' + esc(tpl.policy) + '</span>　|　已完成批次：' + bt.total + ' 个' + (mig.lastBatchId ? '（最近 ' + esc(mig.lastBatchId) + '）' : '') + '</div>';
    html += '<div class="card"><div class="card-title">① 台账模板与导出数据</div>' +
      '<div class="hint" style="margin-bottom:10px">字段（首行为表头的 CSV，或 JSON rows 数组）：</div>' +
      '<div>' + tpl.fields.map(function (f) { return '<span class="pill" style="margin:2px 4px 2px 0;display:inline-block">' + esc(f) + '</span>'; }).join('') + '</div>' +
      '<div class="btn-row" style="margin:14px 0">' +
      '<button class="btn btn-primary" data-action="genMigrationSample">生成示例存量台账（2000 条）</button>' +
      '<button class="btn" data-action="validateMigration" ' + (rows ? '' : 'disabled') + '>执行校验</button>' +
      '<button class="btn btn-danger" data-action="injectDuplicate" ' + (rows ? '' : 'disabled') + '>注入重复码验证 No-Go</button>' +
      '<button class="btn" data-action="clearMigrationRows">清空</button></div>' +
      '<pre class="code">' + esc(csv) + '</pre></div>';
    html += '<div class="card"><div class="card-title">② 阶段 1 Go/No-Go 校验</div>' + reportHtml(rep) +
      '<div class="btn-row" style="margin-top:12px"><button class="btn btn-primary" data-action="importMigration"' + (rep && rep.go ? '' : ' disabled') + '>③ 执行编码对齐导入</button>' +
      '<span class="hint" style="align-self:center">导入以 batchId 幂等；若已有盘点任务回传/对账则拒绝（避免快照不一致）</span></div></div>';
    html += '<div class="card"><div class="card-title">迁移批次报告</div><div class="table-wrap"><table><thead><tr><th>批次号</th><th>导出行数</th><th>对齐台数</th><th>跳过</th><th>完整率</th><th>校验和</th><th>时间</th></tr></thead><tbody>' +
      (batches || '<tr><td colspan="7" class="empty">暂无批次</td></tr>') + '</tbody></table></div>' +
      (samples ? '<div class="card-title" style="margin-top:16px">编码前后对照（最近批次）</div><div class="table-wrap"><table><thead><tr><th>迁移前 asset_code</th><th>迁移后 asset_code</th><th>legacy_code</th><th>二维码（保持不变）</th></tr></thead><tbody>' + samples + '</tbody></table></div>' : '') + '</div>';
    html += '<div class="note warn"><b>迁移期约束</b>：旧二维码系统只读并行 ≥3 个月；每批绑定完成生成批次报告，批次可回滚（解绑 + EPC 入黑名单），<b>回滚不影响资产卡片</b>。导入会同步更新映射表、绑定历史、业务单据、差异单与实盘记录中的 asset_code 引用。</div>';
    $('#main').innerHTML = html;
  }

  /* ---------------- 场地树 YAML 导入导出 ---------------- */
  function treeEditYaml(text, mode) {
    var lines = String(text || '').split('\n');
    if (mode === 'duplicate') {
      var ids = [];
      lines.forEach(function (l, i) {
        var m = l.match(/^(\s*- location_id: )(\d+)(.*)$/);
        if (m) ids.push({ i: i, prefix: m[1], id: m[2], suffix: m[3] });
      });
      if (ids.length > 1) lines[ids[1].i] = ids[1].prefix + ids[0].id + ids[1].suffix;
      return lines.join('\n');
    }
    // 删除第一个 level: 4 的节点块（该节点已被资产引用，校验应判 NO-GO）
    var out = [], i = 0, removed = false;
    while (i < lines.length) {
      if (/^\s*- location_id:/.test(lines[i])) {
        var j = i + 1;
        while (j < lines.length && !/^\s*- location_id:/.test(lines[j]) &&
               (/^\s{2,}/.test(lines[j]) || lines[j].trim() === '')) j++;
        var block = lines.slice(i, j);
        if (!removed && block.some(function (l) { return /^\s*level: 4\s*$/.test(l); })) {
          removed = true; i = j; continue;
        }
      }
      out.push(lines[i]); i++;
    }
    return out.join('\n');
  }
  function treeReportHtml(rep) {
    if (!rep) return '<div class="hint">尚未校验。先导出或编辑 YAML，再执行 Go/No-Go 校验。</div>';
    var issues = '';
    [['格式问题', rep.issues], ['重复 location_id', rep.duplicates], ['房号重复', rep.duplicateRoomCodes],
     ['必填缺失', rep.missing], ['引用无效', rep.invalidRefs], ['层级错误', rep.levelErrors],
     ['结构调整', rep.structural], ['删除被引用节点', rep.removedReferenced]].forEach(function (p) {
      if (p[1] && p[1].length) {
        issues += '<div class="case fail"><div>' + p[0] + ' ' + p[1].length + ' 项：' + esc(JSON.stringify(p[1].slice(0, 3))) + '</div></div>';
      }
    });
    var pv = rep.preview || {};
    return '<div class="grid g4" style="margin-bottom:12px">' +
      stat('节点数', fmt(rep.total), '5 级场地树') +
      stat('唯一 ID', fmt(rep.uniqueIds), 'location_id 为导入锚点') +
      stat('房号组合', fmt(rep.uniqueRoomCodes), '同父节点下唯一') +
      stat('结论', rep.go ? badge('GO 可导入', 'badge-green') : badge('NO-GO 禁止', 'badge-red'), '不通过禁止进入导入阶段') + '</div>' +
      (rep.go ? '<div class="note ok">校验通过。变更预览：新增 ' + (pv.added || 0) + ' / 更新 ' + (pv.updated || 0) +
        ' / 改名 ' + (pv.renamed || 0) + ' / 责任人变更 ' + (pv.custodianChanges || 0) + '（责任变更走单据服务）。</div>'
        : '<div class="note warn">校验未通过，按 v0.4 五阶段门槛<b>禁止导入</b>。</div>') + issues;
  }
  async function viewTreeYaml() {
    var exp = (await call('GET', '/api/settings/locations/yaml')).data;
    var bt = (await call('GET', '/api/settings/locations/yaml/batches')).data;
    var cfg = (await call('GET', '/api/settings/integrations')).data;
    if (state.yamlText === null) state.yamlText = exp.yaml;
    var rep = state.yamlReport;
    var batches = bt.rows.map(function (b) {
      return '<tr><td class="mono">' + esc(b.batch_id) + '</td><td>' + fmt(b.nodeCount) + '</td><td>' + fmt(b.added) + '</td><td>' + fmt(b.renamed) + '</td><td>' + fmt(b.custodianChanges) + '</td><td>' + fmt(b.pathRebuilt) + '</td><td class="mono">' + esc(String(b.imported_at).slice(0, 16)) + '</td></tr>';
    }).join('');
    var rules = (rep ? rep.rules : [
      '格式与 schemaVersion 匹配', 'location_id 唯一', 'room_code 同父节点下唯一（现有房间编号复用）',
      '层级 1–5 且父子连续', 'site_key / custodian_id 引用有效', '已有节点 level 与 parent_id 不得变更',
      '被资产引用的节点不得删除', 'location_path 由服务端重算'
    ]).map(function (r) { return '<li>' + esc(r) + '</li>'; }).join('');

    var html = head('场地树 YAML', '5 级场地树 · 现有房间编号直接复用 · 导出 / 校验 / 导入全链路',
      '<button class="btn" data-action="go" data-arg="settings">返回系统配置</button>');
    html += '<div class="grid g4" style="margin-bottom:16px">' +
      stat('节点数', fmt(exp.nodeCount), '含校区 / 楼栋 / 楼层 / 房间') +
      stat('层级', exp.levels + ' 级', esc(exp.codeSource)) +
      stat('文件格式', badge(esc(exp.fileFormat), 'badge-green'), '零依赖 YAML 子集') +
      stat('最近批次', bt.total ? esc(bt.lastBatchId) : '无', '导入以 batchId 幂等') + '</div>';
    html += '<div class="note ok"><b>已敲定前提</b>：场地树层级与命名规范、现有房间编号均可复用。' +
      '导入以 <span class="code-inline">location_id</span> 为锚做 upsert，<b>room_code 直接沿用现有房号</b>；' +
      '命名与房号可改，层级结构（level / parent_id）不允许调整，需调整时另走变更流程。' +
      '导出文件指纹 <span class="code-inline">' + esc(exp.checksum) + '</span>（含生成时间戳，仅供归档）。</div>';
    html += '<div class="card"><div class="card-title">① 导出 / 编辑 YAML</div>' +
      '<div class="hint" style="margin-bottom:10px">可直接编辑下方文本（改名称、房号、责任人），再执行校验。不要手写 location_path。</div>' +
      '<textarea id="yamlText" spellcheck="false" style="width:100%;min-height:290px;box-sizing:border-box;padding:12px;border:1px solid var(--line);border-radius:8px;background:var(--bg-soft,#fafbfc);color:var(--ink);font-family:Consolas,Monaco,monospace;font-size:12px;line-height:1.65;resize:vertical">' + esc(state.yamlText) + '</textarea>' +
      '<div class="btn-row" style="margin-top:12px">' +
      '<button class="btn" data-action="treeReset">重新导出（丢弃编辑）</button>' +
      '<button class="btn" data-action="treeDownload">下载 .yaml</button>' +
      '<button class="btn btn-primary" data-action="treeValidate">② 执行 Go/No-Go 校验</button>' +
      '<button class="btn btn-danger" data-action="treeInjectDuplicate">注入重复 ID</button>' +
      '<button class="btn btn-danger" data-action="treeInjectDelete">删除被引用节点</button></div></div>';
    html += '<div class="card"><div class="card-title">③ 校验结论与导入</div>' + treeReportHtml(rep) +
      '<div class="btn-row" style="margin-top:12px"><button class="btn btn-primary" data-action="treeImport"' + (rep && rep.go ? '' : ' disabled') + '>执行导入（batchId 幂等）</button>' +
      '<span class="hint" style="align-self:center">导入会重算 location_path、同步资产位置描述；责任人变更生成变更单；已有盘点任务回传/对账时拒绝导入</span></div></div>';
    html += '<div class="card"><div class="card-title">校验规则</div><ul class="hint" style="line-height:1.9;padding-left:20px">' + rules + '</ul>' +
      '<div class="note" style="margin-top:10px">YAML 子集支持缩进映射、标量、对象数组与整行注释；不支持锚点与多行块。' +
      '「现有房间编号可复用」按<b>同一父节点下唯一</b>判定——各楼都可能有 101 室，全局唯一会误判。</div></div>';
    html += '<div class="card"><div class="card-title">导入批次报告</div><div class="table-wrap"><table><thead><tr><th>批次号</th><th>节点</th><th>新增</th><th>改名</th><th>责任人变更</th><th>路径重算</th><th>时间</th></tr></thead><tbody>' +
      (batches || '<tr><td colspan="7" class="empty">暂无导入批次</td></tr>') + '</tbody></table></div></div>';
    $('#main').innerHTML = html;
  }

  /* ---------------- 事件委托（8 项敲定后新增能力） ---------------- */
  document.addEventListener('click', async function (ev) {
    var el2 = ev.target.closest('[data-action]');
    if (!el2) return;
    var act2 = el2.dataset.action;
    var ta = $('#yamlText');
    if (ta && /^tree/.test(act2)) state.yamlText = ta.value;
    try {
      switch (act2) {
        case 'treeReset': state.yamlText = null; state.yamlReport = null; render(); break;
        case 'treeDownload': {
          var blob = new Blob([state.yamlText || ''], { type: 'text/yaml;charset=utf-8' });
          var a = document.createElement('a');
          a.href = URL.createObjectURL(blob); a.download = 'location-tree.yaml'; a.click();
          setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
          toast('已导出 location-tree.yaml', 'good'); break;
        }
        case 'treeValidate': {
          var rv = await call('POST', '/api/settings/locations/yaml/validate', { yaml: state.yamlText || '' });
          if (!result(rv)) break;
          state.yamlReport = rv.data;
          toast(rv.data.go ? '校验通过：GO，可导入' : '校验未通过：NO-GO，已禁止导入', rv.data.go ? 'good' : 'bad');
          render(); break;
        }
        case 'treeInjectDuplicate':
          state.yamlText = treeEditYaml(state.yamlText || '', 'duplicate'); state.yamlReport = null;
          toast('已把第 2 个节点的 location_id 改成第 1 个，校验应判 NO-GO', 'bad'); render(); break;
        case 'treeInjectDelete':
          state.yamlText = treeEditYaml(state.yamlText || '', 'delete'); state.yamlReport = null;
          toast('已删除一个被资产引用的末级节点，校验应判 NO-GO', 'bad'); render(); break;
        case 'treeImport': {
          var ri = await call('POST', '/api/settings/locations/yaml/import', {
            yaml: state.yamlText || '', batchId: 'TREE-UI-' + Date.now(), actor: 'EMP0001'
          });
          if (!result(ri, '导入完成：' + ri.data.batch.batch_id + '，新增 ' + ri.data.batch.added + ' / 改名 ' + ri.data.batch.renamed + ' / 路径重算 ' + ri.data.batch.pathRebuilt)) break;
          state.yamlText = null; state.yamlReport = null; render(); break;
        }
        case 'saveIntegrations': {
          var mode = $('#hrModeSelect').value, endpoint = $('#hrEndpoint').value.trim();
          var body = { hrMode: mode, pdaQty: $('#pdaQty').value, procurementStatus: $('#procStatus').value };
          if (mode === 'MIDDLE_TABLE') body.hrTableName = endpoint; else body.hrEndpoint = endpoint;
          var rs2 = await call('PUT', '/api/settings/integrations', body);
          if (!result(rs2)) break;
          var sy = await call('POST', '/api/integrations/hr/sync', { batchNo: 'HR-UI-' + Date.now() });
          if (!result(sy)) break;
          toast('已保存：HR ' + mode + '，同步 ' + sy.data.rows + ' 条 HR 投影；设备状态 ' + body.procurementStatus, 'good');
          render(); break;
        }
        case 'mountCheck': {
          var rm = await call('POST', '/api/settings/tags/mount-check', { mount_method: 'SCREW' });
          toast('[' + rm.status + '] ' + rm.data.message, rm.status >= 400 ? 'bad' : 'good'); break;
        }
        default: break;
      }
    } catch (e) { toast('操作失败：' + e.message, 'bad'); }
  });

  /* ---------------- 事件委托 ---------------- */
  document.addEventListener('click', async function (ev) {
    var nav = ev.target.closest('.nav-item');
    if (nav) { state.view = nav.dataset.view; render(); return; }
    var el = ev.target.closest('[data-action]');
    if (!el) return;
    var act = el.dataset.action, arg = el.dataset.arg;
    try {
      switch (act) {
        case 'go': state.view = arg; render(); break;
        case 'closeModal': closeModal(); break;
        case 'reset': {
          if (!confirm('重置将清空本地操作数据并恢复 2000 台种子资产，确认继续？')) break;
          if (state.mode === 'api') await call('POST', '/api/admin/reset', {});
          else { state.db = AssetCore.seed(); saveLocal(); }
          state.boot = (await call('GET', '/api/bootstrap')).data;
          toast('已重置', 'good'); render(); break;
        }
        /* 台账 */
        case 'assetSearch': {
          state.assets.keyword = $('#kw').value.trim();
          state.assets.status = $('#fStatus').value; state.assets.site = $('#fSite').value; state.assets.page = 1;
          render(); break;
        }
        case 'assetReset': state.assets = { keyword: '', status: '', site: '', page: 1 }; render(); break;
        case 'assetPage': {
          var max = 999; state.assets.page = Math.max(1, state.assets.page + (arg === 'next' ? 1 : -1));
          if (state.assets.page > max) state.assets.page = max; render(); break;
        }
        case 'assetDetail': await assetDetail(arg); break;
        case 'saveAsset': {
          var rs = await call('PUT', '/api/assets/' + encodeURIComponent(arg), { brand: $('#edBrand').value, model: $('#edModel').value });
          if (result(rs, '非受控字段已保存，version +1')) { closeModal(); render(); }
          break;
        }
        case 'guardedDemo': {
          var code = arg || (state.boot && state.boot.firstAssetCode) || 'IT-NB-26-00001';
          if (!arg) { var ar = await call('GET', '/api/assets?size=1'); code = ar.data.rows[0].asset_code; }
          var rg = await call('PUT', '/api/assets/' + encodeURIComponent(code), { location_id: 9999, status: 'IN_USE' });
          toast('[' + rg.status + '] ' + rg.data.message + '（已写入审计日志）', rg.status >= 400 ? 'bad' : 'good');
          break;
        }
        /* 单据 */
        case 'createDoc': {
          var body = { doc_type: $('#dType').value, asset_code: $('#dAsset').value.trim(), category_code: $('#dCat').value, ref_ticket_no: $('#dRef').value.trim() };
          var rd = await call('POST', '/api/docs', body);
          if (result(rd, '单据已提交：' + (rd.data.doc_no || '') + ' → 状态 ' + (rd.data.status || ''))) render();
          break;
        }
        case 'signDoc': { var rn = await call('POST', '/api/docs/' + encodeURIComponent(arg) + '/sign', {}); if (result(rn, '签收完成，位置/责任人由单据写入')) render(); break; }
        /* 标签 */
        case 'replaceTag': {
          var code2 = $('#tagAsset').value.trim();
          if (!code2) { toast('请填写资产编码，例如 IT-NB-26-00001', 'bad'); break; }
          var rt = await call('POST', '/api/tags/replace', { asset_code: code2, reason: $('#tagReason').value });
          if (result(rt, '换标完成：旧 EPC 入黑名单，台账五字段未变')) render();
          break;
        }
        /* 盘点 */
        case 'createPlan': {
          var rp = await call('POST', '/api/inventory/plans', { planNo: 'INV-2026' });
          if (result(rp, '年度盘点计划已创建：' + rp.data.taskCount + ' 个单元，覆盖率 100%，快照 ' + rp.data.snapshotVersion)) render();
          break;
        }
        case 'viewPackage': {
          var rpk = await call('GET', '/api/inventory/tasks/' + encodeURIComponent(arg) + '/package');
          if (!result(rpk)) break;
          var pkg = rpk.data;
          modal('离线任务包 · ' + pkg.packageId,
            '<div class="note">按 v0.4 第 4.1 节：包内不含金额、不含使用人姓名、不含任何门禁字段。校验 checksum 通过才允许作业。</div>' +
            '<pre class="code">' + esc(JSON.stringify(Object.assign({}, pkg, { items: pkg.items.slice(0, 3) }), null, 2).replace(/"items": \[[\s\S]*?\]/, '"items": [ …共 ' + pkg.expectedCount + ' 条，此处省略… ]')) + '</pre>' +
            '<div class="hint" style="margin-top:10px">expectedCount = ' + pkg.expectedCount + ' · debounceWindowMs = ' + pkg.debounceWindowMs + ' · blacklistEpc = ' + pkg.blacklistEpc.length + ' 条</div>');
          break;
        }
        case 'simUpload': {
          var pkg2 = await call('GET', '/api/inventory/tasks/' + encodeURIComponent(arg) + '/package');
          var sim = await call('POST', '/api/inventory/tasks/' + encodeURIComponent(arg) + '/simulate', {});
          if (sim.status >= 400) { toast('模拟失败：' + sim.data.message, 'bad'); break; }
          var up = await call('POST', '/api/inventory/tasks/' + encodeURIComponent(arg) + '/upload', sim.data);
          if (result(up)) { var s = up.data.stat; toast('回传完成：接收 ' + s.received + ' / 入账 ' + s.accepted + ' / 幂等拦截 ' + s.dedupHits + ' / 去抖 ' + s.debounceHits + ' / 黑名单 ' + s.blacklistHits, 'good'); render(); }
          break;
        }
        case 'batchUpload': {
          var all = (await call('GET', '/api/inventory/tasks')).data.rows;
          var okN = 0; state.suspendSave = true;
          try {
            for (var i = 0; i < all.length; i++) {
              var x = all[i];
              await call('GET', '/api/inventory/tasks/' + x.task_no + '/package');
              var sm = await call('POST', '/api/inventory/tasks/' + x.task_no + '/simulate', {});
              var u = await call('POST', '/api/inventory/tasks/' + x.task_no + '/upload', sm.data);
              if (u.status === 200) okN++;
            }
          } finally { state.suspendSave = false; saveLocal(); }
          toast('批量回传完成：' + okN + '/' + all.length + ' 个单元，采集阶段 asset 表零写入', 'good'); render(); break;
        }
        case 'reconcile': {
          var rr = await call('POST', '/api/inventory/tasks/' + encodeURIComponent(arg) + '/reconcile', {});
          if (result(rr, '对账完成：实盘记录 ' + rr.data.records + ' 条，生成差异单 ' + rr.data.diffOrders + ' 张；asset 表零写入')) render();
          break;
        }
        case 'tamperUpload': case 'clockUpload': {
          var ts = (await call('GET', '/api/inventory/tasks')).data.rows;
          if (!ts.length) { toast('请先创建年度盘点计划', 'bad'); break; }
          var t0 = ts[0];
          var rp0 = await call('GET', '/api/inventory/tasks/' + t0.task_no + '/package');
          var bad = { packageId: rp0.data.packageId, snapshotVersion: rp0.data.snapshotVersion, checksum: rp0.data.checksum, deviceId: 'PDA-02', readLogs: [], clientTime: new Date().toISOString() };
          if (act === 'tamperUpload') bad.checksum = 'sha256:deadbeef';
          else bad.clientTime = new Date(Date.now() + 6 * 60000).toISOString();
          var rb = await call('POST', '/api/inventory/tasks/' + t0.task_no + '/upload', bad);
          toast('[' + rb.status + '] ' + rb.data.message, rb.status >= 400 ? 'bad' : 'good');
          break;
        }
        /* 差异单 */
        case 'approve': {
          var ra = await call('POST', '/api/diffs/' + encodeURIComponent(arg) + '/approve', { action: 'APPROVE' });
          if (result(ra, '审批通过，已回写：' + ra.data.writeback)) render();
          break;
        }
        case 'reject': {
          var reason = prompt('请输入驳回原因（留空用于验证 UC-10 拦截）：');
          if (reason === null) break;
          var rj = await call('POST', '/api/diffs/' + encodeURIComponent(arg) + '/approve', { action: 'REJECT', comment: reason });
          if (result(rj, '已驳回，不回写台账')) render();
          break;
        }
        case 'exportDiffs': {
          var ex = (await call('GET', '/api/diffs/export')).data;
          modal(ex.title, '<div class="note">' + esc(ex.note) + '<br>生成时间 ' + esc(ex.generatedAt) + ' · 快照 ' + esc(ex.snapshotVersion || '无') + '</div>' +
            '<div class="table-wrap"><table><thead><tr><th>单号</th><th>类型</th><th>资产编码</th><th>审批角色</th><th>状态</th></tr></thead><tbody>' +
            (ex.rows.map(function (d) { return '<tr><td class="mono">' + esc(d.diff_no) + '</td><td>' + esc(d.diff_type) + '</td><td class="mono">' + esc(d.asset_code) + '</td><td>' + esc(d.approver_role) + '</td><td>' + esc(d.approval_status) + '</td></tr>'; }).join('') || '<tr><td colspan="5" class="empty">暂无财务审批类差异单</td></tr>') + '</tbody></table></div>');
          break;
        }
        /* 集成 */
        case 'hrEvent': {
          var eid = 'EVT-DEMO-' + Date.now(), res = [];
          for (var k = 0; k < 3; k++) res.push((await call('POST', '/api/integrations/hr/events', { event_id: eid, emp_id: 'EMP0010', change_type: '离职', effective_date: '2026-12-31' })).data);
          toast('推送 3 次：首次生成归还清单，后 2 次被 event_id 幂等拦截（UC-07）', 'good'); render(); break;
        }
        case 'itsmEvent': {
          var rep = (await call('GET', '/api/assets?status=IN_REPAIR&size=1')).data;
          var target = rep.rows.length ? rep.rows[0].asset_code : 'IT-NB-26-00001';
          var ri = await call('POST', '/api/integrations/itsm/events', { event_id: 'ITSM-' + Date.now(), ticket_no: 'INC-26-00888', ticket_type: '报修', status: '已解决', status_version: 2, asset_code: target });
          if (result(ri, '事件已接收（' + target + '）；' + (ri.data.ledgerChanged ? '台账按规则回写 IN_REPAIR→IN_USE' : '按规则不改台账'))) render();
          break;
        }
        case 'accessCheck': {
          var rc = await call('GET', '/api/integrations/access-control');
          toast('[' + rc.status + '] 门禁相关表/字段/接口/定时任务 = ' + rc.data.count + '（UC-11 应为 0）', rc.data.count === 0 ? 'good' : 'bad'); break;
        }
        /* 系统配置：P0#2 / P0#3 */
        case 'saveSettings': {
          var payload = { settings: {
            planNo: $('#setPlanNo').value.trim(),
            windowStart: $('#setWindowStart').value, windowEnd: $('#setWindowEnd').value,
            financialApproverId: $('#setApprover').value,
            approverDelegateId: $('#setDelegate').value || null,
            quarterSampleRate: Number($('#setRate').value),
            financialApprovalDays: Number($('#setDays').value)
          } };
          var rs2 = await call('PUT', '/api/settings/inventory', payload);
          if (result(rs2, '配置已保存：窗口 ' + rs2.data.settings.windowStart + '~' + rs2.data.settings.windowEnd + '，审批人 ' + rs2.data.settings.financialApproverId)) {
            state.settings = rs2.data.settings;
            state.boot = (await call('GET', '/api/bootstrap')).data;
            render();
          }
          break;
        }
        case 'openAssign': {
          var locRow = state.locRows.find(function (x) { return String(x.location_id) === String(arg); });
          var curId = locRow ? locRow.custodian_id : 'EMP0001';
          modal('指定场地管理员 · ' + (locRow ? locRow.location_path : arg),
            '<div class="note">该场地当前责任人：<b>' + esc(empName(curId)) + '</b>。指定后会生成「责任人变更单」，由单据服务同步更新该场地现有资产的 custodian_id 并留审计。</div>' +
            '<div class="field" style="max-width:430px"><label>选择人员（HR 只读投影，共 ' + state.employees.length + ' 人）</label>' +
            '<select class="select" id="assignPerson">' + empOptions(curId, false) + '</select></div>' +
            '<div class="btn-row" style="margin-top:14px"><button class="btn btn-primary" data-action="assignOne" data-arg="' + esc(arg) + '">确认指定</button></div>');
          break;
        }
        case 'assignOne': {
          var sel = $('#assignPerson');
          if (!sel) { toast('请先选择人员', 'bad'); break; }
          var ra2 = await call('POST', '/api/settings/locations/assign', { assignments: [{ location_id: Number(arg), custodian_id: sel.value }], applyToAssets: true });
          if (result(ra2, '已指定责任人，同步 ' + ra2.data.updatedAssets + ' 台资产，变更单 ' + ra2.data.docs.length + ' 张')) { closeModal(); render(); }
          break;
        }
        case 'assignByType': {
          var siteKey = $('#locSiteFilter').value, person = $('#bulkPerson').value, apply = $('#bulkApply').checked;
          if (!person) { toast('请选择要指定的人员', 'bad'); break; }
          var lr2 = (await call('GET', '/api/settings/locations' + (siteKey ? '?site=' + encodeURIComponent(siteKey) : ''))).data;
          var assignments = lr2.rows.map(function (l) { return { location_id: l.location_id, custodian_id: person }; });
          if (!assignments.length) { toast('该场地类型下无场地', 'bad'); break; }
          if (!confirm('将「' + (siteKey ? (SITE_CN[siteKey] || siteKey) : '全部场地类型') + '」共 ' + assignments.length + ' 个场地的责任人指定为 ' + person + (apply ? '，并同步更新现有资产' : '') + '，确认继续？')) break;
          var rb2 = await call('POST', '/api/settings/locations/assign', { assignments: assignments, applyToAssets: apply });
          if (result(rb2, '批量指定完成：' + rb2.data.updatedLocations + ' 个场地 / ' + rb2.data.updatedAssets + ' 台资产')) render();
          break;
        }
        /* 存量台账迁移：P0#1 */
        case 'genMigrationSample': {
          var sm2 = await call('GET', '/api/migration/sample', {});
          state.migrationRows = sm2.data.rows; state.migrationReport = null;
          toast('已生成 ' + state.migrationRows.length + ' 条存量台账（旧码唯一、可完整导出）', 'good'); render(); break;
        }
        case 'validateMigration': {
          if (!state.migrationRows) { toast('请先生成示例台账', 'bad'); break; }
          var rv = await call('POST', '/api/migration/validate', { rows: state.migrationRows, batchId: 'DEMO' });
          state.migrationReport = rv.data;
          toast(rv.data.go ? '校验通过：GO，可执行导入' : '校验未通过：NO-GO，禁止导入', rv.data.go ? 'good' : 'bad');
          render(); break;
        }
        case 'injectDuplicate': {
          if (!state.migrationRows) break;
          var dupRows = state.migrationRows.map(function (r, i) { return i === 1 ? Object.assign({}, r, { old_code: state.migrationRows[0].old_code }) : r; });
          var rd2 = await call('POST', '/api/migration/validate', { rows: dupRows, batchId: 'DEMO-DUP' });
          state.migrationReport = rd2.data;
          toast('已注入重复旧码，校验结论：' + (rd2.data.go ? 'GO（异常）' : 'NO-GO（正确拦截）'), rd2.data.go ? 'bad' : 'good');
          render(); break;
        }
        case 'importMigration': {
          if (!state.migrationReport || !state.migrationReport.go) { toast('请先通过校验', 'bad'); break; }
          if (!confirm('执行编码对齐导入？现有 asset_code 将沿用唯一旧码，单据/映射引用同步更新。')) break;
          var ri2 = await call('POST', '/api/migration/import', { rows: state.migrationRows, batchId: 'MIG-DEMO-' + Date.now() });
          if (result(ri2, '导入完成：对齐 ' + ri2.data.batch.changed + ' 台，批次 ' + ri2.data.batch.batch_id)) {
            state.migrationRows = null; state.migrationReport = null;
            state.boot = (await call('GET', '/api/bootstrap')).data;
            render();
          }
          break;
        }
        case 'clearMigrationRows': { state.migrationRows = null; state.migrationReport = null; render(); break; }
        /* v0.5：AD 域控实时同步 + 默认配置中心 */
        case 'saveAdConfig': {
          var adBody = { ad: {
            server: {
              transport: $('#adTransport').value, host: $('#adHost').value.trim(),
              port: Number($('#adPort').value), baseDN: $('#adBaseDN').value.trim(),
              bindDN: $('#adBindDN').value.trim(), bindPassword: $('#adBindPwd').value,
              domain: $('#adDomain').value.trim(), tlsVerify: $('#adTlsVerify').value === 'true'
            },
            syncMode: $('#adSyncMode').value, pollIntervalSec: Number($('#adPoll').value),
            realtimeSlaSec: Number($('#adSla').value), empIdSource: $('#adEmpSrc').value
          } };
          var ra = await call('PUT', '/api/settings/ad', adBody);
          if (result(ra, 'AD 配置已保存：' + ra.data.ad.syncMode + ' / ' + ra.data.ad.server.transport + '（' + ra.data.appliesTo + '）')) render();
          break;
        }
        case 'adTest': {
          var rt = await call('POST', '/api/integrations/ad/test', {});
          if (!result(rt, '连接探测 ' + (rt.data.go ? 'GO' : 'NO-GO'))) break;
          var checks = (rt.data.checks || []).map(function (c) {
            return '<div class="case ' + (c.go ? 'pass' : 'fail') + '"><div>' + (c.go ? '✅ ' : '❌ ') + esc(c.item) + '<div class="case-detail">' + esc(c.detail) + '</div></div></div>';
          }).join('');
          modal('AD 连接探测 · ' + esc(rt.data.transport),
            '<div class="note ' + (rt.data.mock ? 'warn' : 'ok') + '">' + esc(rt.data.note || '') + '</div>' + checks);
          break;
        }
        case 'adSyncNow': {
          var rsy = await call('POST', '/api/integrations/ad/sync', { batchNo: 'AD-UI-' + Date.now() });
          if (result(rsy, '同步完成：' + rsy.data.log.rows + ' 条，新增 ' + rsy.data.stat.added + ' / 变更 ' + rsy.data.stat.changed + ' / 未匹配 ' + rsy.data.stat.unmatched)) render();
          break;
        }
        case 'adPushEvent': {
          var emp = (state.employees[4] || {}).emp_id || 'EMP0005';
          var usn = 100000 + Date.now() % 800000;
          var ev = {
            events: [{
              event_id: 'AD-UI-' + Date.now(), object_guid: 'UI-GUID-' + Date.now(), usn: usn,
              change_type: 'UPSERT', employee_id: emp, sAMAccountName: 'ad.' + emp.toLowerCase(),
              displayName: '实时推送测试账号', dn: 'CN=实时推送测试,OU=Staff,DC=school,DC=edu,DC=cn',
              memberOf: ['CN=Asset-Admins,OU=Groups,DC=school,DC=edu,DC=cn'],
              userAccountControl: 512, whenChanged: new Date().toISOString()
            }]
          };
          var rp2 = await call('POST', '/api/integrations/ad/events', ev);
          if (result(rp2, '实时事件已入库：接受 ' + rp2.data.accepted + ' / 幂等 ' + rp2.data.idempotent + ' / 乱序 ' + rp2.data.stale + '，水位 ' + rp2.data.hwm)) render();
          break;
        }
        case 'saveDefaults': {
          var reg2 = (await call('GET', '/api/settings/defaults')).data;
          var byKey = {}; (reg2.items || []).forEach(function (i) { byKey[i.key] = i; });
          var items = {}, els = document.querySelectorAll('[data-cfg]');
          for (var ci = 0; ci < els.length; ci++) {
            var el = els[ci], k = el.dataset.cfg, it = byKey[k];
            if (!it || it.immutable || el.disabled) continue;
            if (it.secret && el.value === '******') continue;
            var v;
            try { v = parseCfgValue(el); } catch (e) { toast('配置项 ' + k + ' 格式错误：' + e.message, 'bad'); return; }
            var same = it.type === 'array' ? JSON.stringify(v) === JSON.stringify(it.value) : (v === it.value);
            if (!same) items[k] = v;
          }
          if (!Object.keys(items).length) { toast('没有检测到变更', 'warn'); break; }
          var rdd = await call('PUT', '/api/settings/defaults', { items: items });
          if (result(rdd, '已保存 ' + rdd.data.changed + ' 项默认配置（' + (rdd.data.groups || []).join('、') + '）')) render();
          break;
        }
        case 'openSuperAdminPwd': {
          modal('修改超级管理员密码 · admin',
            '<div class="note warn">首登强制改密：新密码须 ≥10 位且包含大小写字母、数字与特殊符号，不得与引导密码相同。改密后自动签发完整令牌。</div>' +
            '<div class="field"><label>原密码（引导密码 Admin@2026）</label><input class="input" type="password" id="saOld"></div>' +
            '<div class="field"><label>新密码</label><input class="input" type="password" id="saNew"></div>' +
            '<div class="btn-row" style="margin-top:12px"><button class="btn btn-primary" data-action="changeSuperAdminPwd">确认改密</button></div>');
          break;
        }
        case 'changeSuperAdminPwd': {
          var oldPw = $('#saOld').value, newPw = $('#saNew').value;
          var rpw = await call('POST', '/api/auth/change-password', { old_password: oldPw, new_password: newPw });
          if (rpw.status >= 400) { toast('[' + rpw.status + '] ' + (rpw.data.message || '改密失败'), 'bad'); break; }
          if (rpw.data.mode === 'prototype') { toast('原型引擎不启用鉴权，请在 --engine=pg 生产模式下完成首登改密', 'warn'); break; }
          ROLE_PW['超级管理员'] = newPw;
          if (rpw.data.token) state.tokens['超级管理员'] = rpw.data.token;
          closeModal(); toast('改密成功，已获得完整令牌', 'good'); render(); break;
        }
        case 'selftest': {
          $('#selftestBox').innerHTML = '<div class="hint">运行中…</div>';
          var st = await call('POST', '/api/selftest', {});
          var box = st.data.cases.map(function (c) { return '<div class="case ' + (c.pass ? 'pass' : 'fail') + '"><div><div><span class="case-id">' + esc(c.id) + '</span> ' + (c.pass ? '✅ ' : '❌ ') + esc(c.name) + '</div><div class="case-detail">' + esc(c.detail) + '</div></div></div>'; }).join('');
          $('#selftestBox').innerHTML = '<div class="note ' + (st.data.failed ? 'warn' : 'ok') + '"><b>自检结果：' + st.data.passed + '/' + st.data.total + ' 通过</b>（在隔离数据集上执行，主数据未改动）</div>' + box;
          break;
        }
      }
    } catch (e) { toast('操作异常：' + e.message, 'bad'); console.error(e); }
  });

  document.addEventListener('change', function (ev) {
    if (ev.target.id === 'roleSelect') { state.role = ev.target.value; if (state.view === 'diffs' || state.view === 'inventory' || state.view === 'settings' || state.view === 'identity') render(); }
    if (ev.target.id === 'diffFilter') { state.diffFilter = ev.target.value; render(); }
    if (ev.target.id === 'locSiteFilter') { state.locSiteFilter = ev.target.value; render(); }
  });
  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'Enter' && ev.target.id === 'kw') { state.assets.keyword = ev.target.value.trim(); state.assets.page = 1; render(); }
    if (ev.key === 'Escape') closeModal();
  });
  $('#modalMask').addEventListener('click', function (ev) { if (ev.target.id === 'modalMask') closeModal(); });

  init();
})();
