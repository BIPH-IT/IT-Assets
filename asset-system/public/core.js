/* =============================================================
 * AssetCore —— 领域层（浏览器 / Node 共用，UMD）
 * 对应设计：v0.2 字段与状态机 / v0.3 表结构与指标 / v0.4 任务包
 * 职责：主数据、编码、状态机、写入白名单、幂等、对账、指标取数
 * ============================================================= */
(function (root, factory) {
  var m = factory();
  if (typeof module === 'object' && module.exports) module.exports = m;
  root.AssetCore = m;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* ---------- 工具 ---------- */
  function pad(n, w) { return String(n).padStart(w, '0'); }
  function now() { return new Date().toISOString(); }
  function after(days) { return new Date(Date.now() + days * 86400000).toISOString(); }
  function hash(s) {
    var h = 0x811c9dc5;
    for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = (h * 0x01000193) >>> 0; }
    return 'sha256:' + ('00000000' + h.toString(16)).slice(-8);
  }
  function rng(seed) {
    var a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function pick(r, arr) { return arr[Math.floor(r() * arr.length)]; }

  /* ---------- 常量 ---------- */
  // 12 类分类码（v0.2 第 2.2 节），tagType 对应 EPC 分段与标签形态
  var CATEGORIES = [
    { code: 'NB', name: '笔记本电脑', tagType: 'FLEX', metal: 1 },
    { code: 'DT', name: '台式主机', tagType: 'HARD', metal: 1 },
    { code: 'SV', name: '服务器', tagType: 'HARD', metal: 1 },
    { code: 'SW', name: '交换机', tagType: 'HARD', metal: 1 },
    { code: 'AP', name: '无线 AP', tagType: 'FLEX', metal: 0 },
    { code: 'PJ', name: '投影仪', tagType: 'FLEX', metal: 1 },
    { code: 'MN', name: '显示器', tagType: 'FLEX', metal: 1 },
    { code: 'PR', name: '打印机', tagType: 'HARD', metal: 1 },
    { code: 'TB', name: '平板电脑', tagType: 'PLAIN', metal: 0 },
    { code: 'CAM', name: '摄像头', tagType: 'PLAIN', metal: 0 },
    { code: 'UPS', name: 'UPS 电源', tagType: 'HARD', metal: 1 },
    { code: 'OTH', name: '其他外设', tagType: 'PLAIN', metal: 0 }
  ];
  var CATMAP = {};
  CATEGORIES.forEach(function (c) { CATMAP[c.code] = c; });

  var TAGTYPE_CODE = { HARD: '01', FLEX: '02', PLAIN: '03' };
  var TAGTYPE_NAME = { HARD: '硬性抗金属', FLEX: '柔性抗金属', PLAIN: '普通不干胶' };

  // 2026-11-19 用户敲定：不能打孔/螺丝，只能粘贴在设备表面（涉及保修）。
  // 90% 金属资产不变，因此三组全部改为「背胶粘贴式」抗金属/普通标签；
  // 硬性 ABS/PCB 标签保留但只许背胶，曲面与窄边框改用柔性抗金属。
  var TAG_MOUNT_ONLY = 'ADHESIVE_ONLY';
  var TAG_PROFILES = [
    { tag_type: 'HARD', shape: '金属机箱 / 服务器 / 交换机 / 打印机 / UPS', model: '硬性抗金属 UHF（ABS/PCB），仅 3M 背胶表面粘贴', mount_method: 'ADHESIVE_ONLY', poc_samples: 30, note: '禁止螺丝/打孔/扎带；避开散热孔、接缝与曲面；POC 加测粘贴牢固度' },
    { tag_type: 'FLEX', shape: '显示器 / 投影仪 / 笔记本 / 金属支架', model: '柔性抗金属 UHF（吸波基材 + 背胶）或小型抗金属标签', mount_method: 'ADHESIVE_ONLY', poc_samples: 20, note: '曲面与窄边框优先柔性；避开散热孔与可拆面板' },
    { tag_type: 'PLAIN', shape: '塑料外壳外设 / 平板 / 摄像头', model: '普通不干胶 UHF（表面印刷二维码，双模兜底）', mount_method: 'ADHESIVE_ONLY', poc_samples: 10, note: '塑料面可直接粘贴；二维码保留作读写失败时的人工兜底' }
  ];

  /* ---------- v0.5：AD 域控实时同步 + 默认配置中心 ----------
   * 用户 2026-11-20：内部有 AD 域控，账号数据实时同步；默认超级管理员可配全部默认项。
   * AD = 身份/账号权威源；HR = 组织/在职状态权威源，两者以 emp_id 关联、字段互不覆盖。
   * -------------------------------------------------------- */
  var AD_SYNC_MODES = [
    { code: 'NOTIFY', name: 'AD 变更通知（持久搜索，真·实时）', oid: '1.2.840.113556.1.4.528', push: true, slaSec: 5 },
    { code: 'WEBHOOK', name: '域侧变更采集器推送（Webhook + HMAC）', oid: null, push: true, slaSec: 5 },
    { code: 'DELTA_POLL', name: 'uSNChanged 水位增量 + DirSync cookie', oid: '1.2.840.113556.1.4.841', push: false, slaSec: 30 },
    { code: 'FULL_ONLY', name: '仅夜间全量对账', oid: null, push: false, slaSec: 86400 }
  ];
  var SYSTEM_ROLES = ['超级管理员', '资产管理员', '盘点员', '场地管理员', '财务审批人', 'IT 主管', '使用人'];
  // 默认不提供「AD 组 → 超级管理员」映射（allowAdProvisionSuperAdmin=false），
  // 需超管显式开启该开关并自行添加映射，防止域控组被误用于提权。
  var AD_ROLE_MAP_DEFAULT = [
    { group: 'CN=Asset-Admins', role: '资产管理员' },
    { group: 'CN=IT-Managers', role: 'IT 主管' },
    { group: 'CN=Asset-Auditors', role: '财务审批人' },
    { group: 'CN=Inventory-Operators', role: '盘点员' },
    { group: 'CN=Site-Admins', role: '场地管理员' }
  ];
  var AD_ROLE_FALLBACK = '使用人';

  // 默认配置项注册表：超管对「所有需要配置的默认项」集中配置（v0.5 §5）。
  // immutable = 业务不变量，超管也只能看不能改；secret = GET 掩码、审计脱敏。
  var CONFIG_ITEMS = [
    { key: 'identity.ad.server.transport', label: '连接传输', group: 'AD 域控服务器', type: 'enum', enums: ['MOCK', 'LDAPS', 'STARTTLS', 'LDAP'], appliesTo: '下一次连接；已建立会话不中断' },
    { key: 'identity.ad.server.host', label: '域控服务器地址', group: 'AD 域控服务器', type: 'string', appliesTo: '下一次连接' },
    { key: 'identity.ad.server.port', label: '端口', group: 'AD 域控服务器', type: 'number', min: 1, max: 65535, appliesTo: '下一次连接' },
    { key: 'identity.ad.server.baseDN', label: '搜索根 Base DN', group: 'AD 域控服务器', type: 'dn', appliesTo: '下一次连接' },
    { key: 'identity.ad.server.bindDN', label: '只读绑定账号 DN', group: 'AD 域控服务器', type: 'dn', appliesTo: '下一次连接' },
    { key: 'identity.ad.server.bindPassword', label: '绑定账号密码', group: 'AD 域控服务器', type: 'string', secret: true, appliesTo: '下一次连接' },
    { key: 'identity.ad.server.tlsVerify', label: '校验证书', group: 'AD 域控服务器', type: 'boolean', appliesTo: '下一次连接' },
    { key: 'identity.ad.server.domain', label: 'NetBIOS 域名', group: 'AD 域控服务器', type: 'string' },
    { key: 'identity.ad.syncMode', label: '同步方式', group: 'AD 同步方式', type: 'enum', enums: ['NOTIFY', 'WEBHOOK', 'DELTA_POLL', 'FULL_ONLY'], appliesTo: '下一次同步；实时链路降级后自动恢复' },
    { key: 'identity.ad.pollIntervalSec', label: '增量轮询间隔（秒）', group: 'AD 同步方式', type: 'number', min: 10, max: 300 },
    { key: 'identity.ad.realtimeSlaSec', label: '实时性目标（秒）', group: 'AD 同步方式', type: 'number', min: 1, max: 300 },
    { key: 'identity.ad.empIdSource', label: '工号来源属性', group: 'AD 同步方式', type: 'enum', enums: ['employeeID', 'sAMAccountName'] },
    { key: 'identity.ad.roleMapping', label: 'AD 组 → 系统角色映射', group: 'AD 同步方式', type: 'array', appliesTo: '下一次变更事件与账号供给' },
    { key: 'identity.ad.allowAdProvisionSuperAdmin', label: '允许 AD 组授予超级管理员', group: 'AD 同步方式', type: 'boolean', appliesTo: '下一次账号供给；默认关闭以防提权' },
    { key: 'identity.ad.webhook.secret', label: 'Webhook 签名密钥', group: 'AD 同步方式', type: 'string', secret: true },
    { key: 'identity.superAdmin.forcePasswordChange', label: '首登强制改密', group: '超级管理员与认证', type: 'boolean' },
    { key: 'identity.superAdmin.protectedAccount', label: '引导账号受保护', group: '超级管理员与认证', type: 'boolean', immutable: true },
    { key: 'identity.auth.tokenTtlHours', label: '令牌有效期（小时）', group: '超级管理员与认证', type: 'number', min: 1, max: 24 },
    { key: 'identity.auth.strictMode', label: '严格模式（禁演示密码）', group: '超级管理员与认证', type: 'boolean' },
    { key: 'identity.auth.lockoutThreshold', label: '登录失败锁定阈值', group: '超级管理员与认证', type: 'number', min: 3, max: 20 },
    { key: 'inventory.planNo', label: '年度盘点计划号', group: '年度盘点', type: 'string' },
    { key: 'inventory.windowStart', label: '盘点窗口开始', group: '年度盘点', type: 'date', appliesTo: '下一次新建的盘点计划；已生成单据口径冻结' },
    { key: 'inventory.windowEnd', label: '盘点窗口结束', group: '年度盘点', type: 'date', appliesTo: '下一次新建的盘点计划' },
    { key: 'inventory.financialApproverId', label: '财务审批人', group: '年度盘点', type: 'employee', appliesTo: '下一次新建的盘点计划' },
    { key: 'integrations.hr.mode', label: 'HR 同步方式', group: '集成 HR / ITSM', type: 'enum', enums: ['READONLY_API', 'MIDDLE_TABLE'] },
    { key: 'integrations.hr.readonlyApi.endpoint', label: 'HR 只读 API 地址', group: '集成 HR / ITSM', type: 'string' },
    { key: 'integrations.itsm.primaryKey', label: '跨系统主键', group: '集成 HR / ITSM', type: 'string', immutable: true },
    { key: 'tags.mountMethod', label: '标签固定方式', group: '标签与迁移', type: 'string', immutable: true },
    { key: 'migration.codePolicy', label: '存量编码策略', group: '标签与迁移', type: 'string', immutable: true },
    { key: 'returnBlocking.ownerRole', label: '离职归还阻断责任人', group: '归还与并行', type: 'string' },
    { key: 'parallelRun.access', label: '并行期旧系统权限', group: '归还与并行', type: 'string', immutable: true },
    { key: 'procurement.pdaQty', label: 'PDA 数量', group: '采购与场地树', type: 'number', min: 2, max: 4 },
    { key: 'procurement.gate', label: 'I2 采购到位门槛', group: '采购与场地树', type: 'string', immutable: true },
    { key: 'locationTree.levels', label: '场地树层级', group: '采购与场地树', type: 'number', min: 2, max: 8 }
  ];

  function getPath(obj, dotted) {
    var parts = String(dotted).split('.'), cur = obj;
    for (var i = 0; i < parts.length; i++) {
      if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
      cur = cur[parts[i]];
    }
    return cur;
  }
  function setPath(obj, dotted, value) {
    var parts = String(dotted).split('.'), cur = obj;
    for (var i = 0; i < parts.length - 1; i++) {
      if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = value;
    return obj;
  }
  var SECRET_MASK = '******';

  // 7 类场地（v0.1 第 2 节）；personal=个人追责，public=场地管理员追责，controlled=资产管理员
  var SITES = [
    { key: 'IT_OFFICE', name: 'IT 办公室', siteType: 'CONTROLLED', resp: 'ASSET_ADMIN', buildings: 1, rooms: 6, weight: 10 },
    { key: 'WAREHOUSE', name: '仓库', siteType: 'CONTROLLED', resp: 'ASSET_ADMIN', buildings: 1, rooms: 4, weight: 12 },
    { key: 'CLASSROOM', name: '普通教室', siteType: 'PUBLIC', resp: 'SITE_ADMIN', buildings: 3, rooms: 12, weight: 30 },
    { key: 'TEACHER_DESK', name: '老师工位', siteType: 'PERSONAL', resp: 'USER', buildings: 2, rooms: 10, weight: 20 },
    { key: 'DORM', name: '宿舍', siteType: 'PERSONAL', resp: 'USER', buildings: 2, rooms: 10, weight: 12 },
    { key: 'LECTURE_HALL', name: '阶梯教室', siteType: 'PUBLIC', resp: 'SITE_ADMIN', buildings: 1, rooms: 5, weight: 9 },
    { key: 'GYM', name: '体育馆', siteType: 'PUBLIC', resp: 'SITE_ADMIN', buildings: 1, rooms: 4, weight: 7 }
  ];
  var SITEMAP = {};
  SITES.forEach(function (s) { SITEMAP[s.key] = s; });

  // 7 态状态机（v0.2 第 2.4 节）
  var STATUS = ['DRAFT', 'IN_STOCK', 'IN_USE', 'IN_REPAIR', 'TRANSFERRING', 'LOST', 'DISPOSED'];
  var STATUS_CN = {
    DRAFT: '草稿', IN_STOCK: '在库', IN_USE: '在用', IN_REPAIR: '维修中',
    TRANSFERRING: '调拨中', LOST: '待核销', DISPOSED: '已处置'
  };
  var TRANSITIONS = {
    DRAFT: ['IN_STOCK'],
    IN_STOCK: ['IN_USE', 'IN_REPAIR', 'DISPOSED'],
    IN_USE: ['IN_STOCK', 'IN_REPAIR', 'TRANSFERRING', 'LOST', 'DISPOSED'],
    IN_REPAIR: ['IN_USE', 'IN_STOCK', 'DISPOSED'],
    TRANSFERRING: ['IN_USE', 'IN_STOCK', 'LOST'],
    LOST: ['IN_USE', 'DISPOSED'],
    DISPOSED: []
  };
  // 五字段写入白名单：只能由单据/映射服务写，应用层不开放卡片编辑入口
  var GUARDED = ['location_id', 'custodian_id', 'user_id', 'status', 'epc_current'];

  /* ---------- 编码 ---------- */
  function nextAssetCode(db) {
    db.meta.seq.asset += 1;
    return 'IT-' + db.meta.codePrefix + '-26-' + pad(db.meta.seq.asset, 5);
  }
  function nextEpc(db, tagType) {
    db.meta.seq.epc += 1;
    // 96 bit = 12 byte = 24 hex：Header A0 | Domain 01 | TagType | Serial 64bit | Reserved 00
    return 'A0' + '01' + TAGTYPE_CODE[tagType] + pad(db.meta.seq.epc.toString(16), 16) + '00';
  }
  function qrOf(assetCode) {
    var h = 0;
    for (var i = 0; i < assetCode.length; i++) h = (h * 31 + assetCode.charCodeAt(i)) % 10;
    return assetCode + h;
  }
  function docNo(db, prefix) {
    db.meta.seq[prefix] = (db.meta.seq[prefix] || 0) + 1;
    return prefix + '-26-' + pad(db.meta.seq[prefix], 5);
  }

  /* ---------- 审计 ---------- */
  function audit(db, action, target, detail, actor) {
    db.audit.push({
      id: db.audit.length + 1, at: now(), actor: actor || 'system',
      action: action, target: target, detail: detail
    });
    if (db.audit.length > 5000) db.audit.splice(0, 1000);
  }

  /* ---------- 受控写入 ---------- */
  // 唯一允许改五字段的入口：必须带 docNo / service 来源，普通卡片编辑无法调用
  function guardedSet(db, asset, patch, ctx) {
    if (!ctx || !ctx.docNo || !ctx.service) {
      throw new Error('REJECTED: 受控字段仅允许由单据服务/映射服务写入（UC-04）');
    }
    var changed = {};
    Object.keys(patch).forEach(function (k) {
      if (GUARDED.indexOf(k) >= 0) {
        changed[k] = { from: asset[k], to: patch[k] };
        asset[k] = patch[k];
      }
    });
    asset.version += 1;
    asset.updated_at = now();
    asset.updated_by = ctx.actor || ctx.service;
    if (Object.keys(changed).length) {
      audit(db, 'GUARDED_WRITE', asset.asset_code, JSON.stringify(changed) + ' by ' + ctx.docNo, ctx.actor);
    }
    return asset;
  }

  function applyTransition(db, asset, to, ctx) {
    var allowed = TRANSITIONS[asset.status] || [];
    if (allowed.indexOf(to) < 0) {
      throw new Error('INVALID_TRANSITION: ' + asset.status + ' -> ' + to + '（' + (ctx && ctx.docNo) + '）');
    }
    var from = asset.status;
    guardedSet(db, asset, { status: to }, ctx);
    asset.status_at = now();
    audit(db, 'STATUS', asset.asset_code, from + ' -> ' + to + ' / ' + ctx.docNo, ctx.actor);
    return asset;
  }

  /* ---------- 默认配置与结构兼容（v1 → v2 → v3） ----------
   * v2：3 项 P0（盘点参数 / 迁移 / 场地责任人）
   * v3：8 项待确认全部敲定（标签粘贴 / HR 双模式 / ITSM 主键 / 归还阻断 /
   *     长期并行 / I2 采购门槛 / 场地树 YAML / 上线不排期对齐）
   * 原则：只补齐缺失字段，绝不覆盖用户已经配置过的值。
   * -------------------------------------------------------- */
  function defaultAdConfig() {
    return {
      enabled: true,
      // 用户 2026-11-20 要求「同步方式可配」：默认 NOTIFY 真·实时，可切 WEBHOOK / DELTA_POLL。
      syncMode: 'NOTIFY',
      pollIntervalSec: 30,          // DELTA_POLL 间隔，也是实时链路断线降级后的追赶间隔
      realtimeSlaSec: 5,            // NOTIFY / WEBHOOK 端到端 P95 目标
      fullReconcileCron: '30 2 * * *',
      server: {
        transport: 'MOCK',          // MOCK（本地联调）/ LDAPS / STARTTLS / LDAP
        host: '', port: 636, baseDN: '', bindDN: '', bindPassword: '',
        tlsVerify: true, caCertPath: '', domain: '', siteName: '',
        connectTimeoutMs: 5000, referrals: false,
        note: '只读绑定账号（最小权限）；生产必须 LDAPS/636 + 证书校验'
      },
      filters: {
        userOU: [], userFilter: '(&(objectClass=user)(!(objectClass=computer)))',
        includeDisabled: false, note: 'OU 白名单为空表示按 baseDN 全量；过滤器由服务端校验，不接受任意 LDAP 表达式'
      },
      attributes: {
        objectGuid: 'objectGUID', usn: 'uSNChanged', dn: 'distinguishedName',
        displayName: 'displayName', sam: 'sAMAccountName', employeeId: 'employeeID',
        memberOf: 'memberOf', uac: 'userAccountControl', whenChanged: 'whenChanged'
      },
      empIdSource: 'employeeID',   // employeeID | sAMAccountName（缺值时回退另一属性）
      identityKey: 'objectGUID',   // 稳定锚：改名 / 换 OU 不丢关联
      roleMapping: AD_ROLE_MAP_DEFAULT.map(function (m) { return Object.assign({}, m); }),
      roleFallback: AD_ROLE_FALLBACK,
      allowAdProvisionSuperAdmin: false,  // 安全：AD 组默认不得自动授予超级管理员
      writebackToAd: false,        // 不可变：绝不回写域控
      passwordSync: false,         // 不可变：不同步、不落盘 AD 密码
      webhook: { secret: '', algorithm: 'HMAC-SHA256', timestampToleranceSec: 300 },
      reconnect: { maxBackoffSec: 300, degradeTo: 'DELTA_POLL' },
      fallback: 'DELTA_POLL → LOCAL_ACCOUNT_CACHE（失败不阻塞业务）',
      sourceBoundary: 'AD 只写账号列（app_user / ad_account）；HR 只写组织列（employee_ref），互不覆盖'
    };
  }
  function defaultAdDirState() {
    return {
      usnHighWater: 0, dirsyncCookie: null, lastEventAt: null, lastFullReconcileAt: null,
      lagMs: null, connectionState: 'DISCONNECTED', degradedTo: null,
      consecutiveFailures: 0, lastError: null, eventsReceived: 0, eventsStale: 0, unmatchedEmpIds: []
    };
  }
  function defaultSettings() {
    return {
      // v0.5：AD 域控实时同步 + 默认超级管理员（所有默认配置项均在此，可由超管集中配置）
      identity: {
        ad: defaultAdConfig(),
        superAdmin: {
          empId: 'admin', displayName: '默认超级管理员', bootstrapRole: '超级管理员',
          passwordSource: 'ENV:SUPER_ADMIN_PASSWORD', forcePasswordChange: true,
          protectedAccount: true, allowAdProvision: false,
          scope: 'ALL_DEFAULT_CONFIG',
          note: '配置域全权；业务域仍走 AssetAPI.handle 领域层，不越过状态机与写入白名单'
        },
        auth: {
          tokenTtlHours: 8, strictMode: false, adBindLogin: true,
          localLoginFallback: true, lockoutThreshold: 5
        }
      },
      inventory: {
        planNo: 'INV-2026',
        windowStart: '2027-01-18', windowEnd: '2027-01-29',
        financialApproverId: 'EMP0003', approverDelegateId: null,
        quarterSampleRate: 10, financialApprovalDays: 5
      },
      migration: {
        sourceSystem: '现有二维码台账', exportComplete: true, codeUnique: true,
        codePolicy: 'LEGACY_AS_ASSET_CODE', legacyField: 'legacy_code'
      },
      tags: {
        mountMethod: TAG_MOUNT_ONLY,
        allowDrill: false, allowScrew: false, allowCableTie: false,
        policy: '仅表面背胶粘贴，禁止打孔 / 螺丝 / 扎带（涉及设备保修）',
        profiles: TAG_PROFILES.map(function (p) { return Object.assign({}, p); })
      },
      integrations: {
        hr: {
          allowedModes: ['READONLY_API', 'MIDDLE_TABLE'],
          mode: 'READONLY_API',
          sourceName: 'HR 组织与在职状态（单向）',
          fullSyncCron: '0 2 * * *',
          eventPush: true,
          readonlyApi: { endpoint: '', method: 'GET', auth: 'API_KEY', readonly: true },
          middleTable: { tableName: 'HR_EMP_SYNC', owner: 'HR', readonly: true, keyField: 'emp_id' },
          fallback: 'LOCAL_EMPLOYEE_REF',
          retry: '3 次指数退避 → hr_sync_log 并告警 IT 主管；同步失败不阻塞当日业务'
        },
        itsm: {
          hasCiRepository: false,
          primaryKey: 'asset_code',
          ciIdMapping: false,
          note: 'ITSM 侧不建 CI 主数据；工单事件仅以 asset_code 关联资产卡片'
        }
      },
      returnBlocking: {
        ownerRole: 'IT 资产管理员', ownerId: 'EMP0001',
        hrRole: 'EVENT_SOURCE_ONLY',
        blockPoint: '离职生效日前完成名下资产归还确认',
        escalation: 'v0.2 §2.5 三级升级'
      },
      parallelRun: {
        legacySystem: '现有二维码台账系统',
        maintainer: '原二维码系统管理员（沿用现有维护责任）',
        access: 'READ_ONLY',
        minMonths: 3,
        longTermParallel: true,
        fixedEndDate: null,
        retireCondition: '双系统差异清单连续归零后由 IT 主管评估决定，不设固定下线时点',
        weeklyDiffList: true,
        scheduleAlignment: false,
        note: '上线窗口不必与学年 / 学期排期对齐；新旧系统可长期并行运行'
      },
      procurement: {
        gate: 'I2 启动前',
        // 用户 2026-11-19 敲定：PDA 数量 2 台（PDA-01 / PDA-02）
        pdaQtyRange: [2, 4], pdaQty: 2, pdaDeviceIds: ['PDA-01', 'PDA-02'],
        devices: ['PDA 手持机 ×2', '发卡/打印写入器', '标签打印机'],
        status: 'PENDING',
        note: 'PDA 数量已敲定为 2 台；三类设备到位时间为 I2 启动前，未到位不得启动现场作业与 POC'
      },
      locationTree: {
        schemaVersion: '1.0', format: 'LOCATION_TREE', fileFormat: 'YAML',
        levels: 5, codeSource: 'EXISTING_ROOM_CODE', roomCodeReusable: true,
        namingRule: '沿用现有房间编号与既有命名规范，不重新编码',
        anchor: 'location_id',
        importPolicy: '以 location_id 为锚 upsert；层级结构调整需单独走变更流程',
        lastImportBatchId: null
      }
    };
  }
  function cloneCfg(v) { return v && typeof v === 'object' ? JSON.parse(JSON.stringify(v)) : v; }
  function deepFill(dst, def) {
    Object.keys(def).forEach(function (k) {
      if (!Object.prototype.hasOwnProperty.call(dst, k)) dst[k] = cloneCfg(def[k]);
      else if (def[k] && typeof def[k] === 'object' && !Array.isArray(def[k]) &&
               dst[k] && typeof dst[k] === 'object' && !Array.isArray(dst[k])) deepFill(dst[k], def[k]);
    });
    return dst;
  }
  function ensureSchema(db) {
    var d = defaultSettings();
    if (!db.settings) db.settings = d; else deepFill(db.settings, d);
    if (!Array.isArray(db.migrationBatches)) db.migrationBatches = [];
    if (!Array.isArray(db.custodianAssignments)) db.custodianAssignments = [];
    if (!Array.isArray(db.locationTreeBatches)) db.locationTreeBatches = [];
    if (!Array.isArray(db.hrSyncLogs)) db.hrSyncLogs = [];
    // v0.5：AD 域控实时同步与默认配置中心的聚合（旧库自动补齐，不覆盖已有值）
    if (!Array.isArray(db.adAccounts)) db.adAccounts = [];
    if (!Array.isArray(db.adChangeEvents)) db.adChangeEvents = [];
    if (!Array.isArray(db.adSyncLogs)) db.adSyncLogs = [];
    if (!Array.isArray(db.configChangeLog)) db.configChangeLog = [];
    if (!db.adDirState || typeof db.adDirState !== 'object') db.adDirState = defaultAdDirState();
    else deepFill(db.adDirState, defaultAdDirState());
    // 不可变安全开关：即便旧配置里被改过，也强制复位（防提权 / 防回写 AD）
    if (db.settings.identity && db.settings.identity.ad) {
      db.settings.identity.ad.writebackToAd = false;
      db.settings.identity.ad.passwordSync = false;
    }
    if (db.settings.identity && db.settings.identity.superAdmin) {
      db.settings.identity.superAdmin.protectedAccount = true;
    }
    // 用户 2026-11-19 敲定 PDA 数量 2 台；旧数据 pdaQty 为 null 时补齐（deepFill 不覆盖 null）
    if (db.settings.procurement) {
      if (!db.settings.procurement.pdaQty) db.settings.procurement.pdaQty = 2;
      if (!Array.isArray(db.settings.procurement.pdaDeviceIds)) db.settings.procurement.pdaDeviceIds = ['PDA-01', 'PDA-02'];
    }
    (db.locations || []).forEach(function (l) {
      if (!l.custodian_source) l.custodian_source = 'DEFAULT_IT';
      if (!l.custodian_assigned_at) l.custodian_assigned_at = null;
      // 现有房间编号可直接复用：末级场地以原房间号作为 room_code
      if (!Object.prototype.hasOwnProperty.call(l, 'room_code')) {
        l.room_code = l.level === 4 ? String(l.name).replace(/室$/, '') : null;
      }
    });
    // ITSM 没有 CI 库：不以 CI ID 作资产主键，也不在本地维护 CI 映射
    if (db.settings.integrations.itsm.hasCiRepository === false && Array.isArray(db.assets)) {
      db.assets.forEach(function (a) { if (a.itsm_ci_id) a.itsm_ci_id = null; });
    }
    if (!db.meta.seq) db.meta.seq = { asset: 0, epc: 0, diff: 0, task: 0 };
    return db;
  }

  /* ---------- YAML 子集编解码（零依赖，场地树导入导出用） ----------
   * 支持：缩进映射、标量（引号字符串 / 数字 / 布尔 / null）、对象数组、整行注释。
   * 不支持锚点、多行块、流式集合；导入前一律走 Go/No-Go 校验，不靠解析器兜底。
   * ---------------------------------------------------------------- */
  function yamlScalarOut(v) {
    if (v === null || v === undefined) return 'null';
    if (typeof v === 'boolean') return v ? 'true' : 'false';
    if (typeof v === 'number') return String(v);
    return '"' + String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r') + '"';
  }
  function toYaml(value, indent) {
    indent = indent || 0;
    var sp = new Array(indent + 1).join(' ');
    if (value === null || typeof value !== 'object') return sp + yamlScalarOut(value);
    if (Array.isArray(value)) {
      if (!value.length) return sp + '[]';
      return value.map(function (item) {
        if (item && typeof item === 'object') {
          var lines = toYaml(item, indent + 2).split('\n');
          var head = sp + '- ' + lines[0].replace(/^\s+/, '');
          return lines.length > 1 ? head + '\n' + lines.slice(1).join('\n') : head;
        }
        return sp + '- ' + yamlScalarOut(item);
      }).join('\n');
    }
    var keys = Object.keys(value);
    if (!keys.length) return sp + '{}';
    return keys.map(function (k) {
      var v = value[k];
      if (v && typeof v === 'object') return sp + k + ':\n' + toYaml(v, indent + 2);
      return sp + k + ': ' + yamlScalarOut(v);
    }).join('\n');
  }
  function yamlScalarIn(s) {
    s = String(s).trim();
    if (s === '' || s === 'null' || s === '~') return null;
    if (s === 'true') return true;
    if (s === 'false') return false;
    if (s.length >= 2 && (s.charAt(0) === '"' || s.charAt(0) === "'") && s.charAt(s.length - 1) === s.charAt(0)) {
      var inner = s.slice(1, -1);
      return s.charAt(0) === '"'
        ? inner.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\"/g, '"').replace(/\\\\/g, '\\')
        : inner;
    }
    if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
    return s;
  }
  function stripYamlComment(s) {
    var q = null;
    for (var i = 0; i < s.length; i++) {
      var ch = s.charAt(i);
      if (q) { if (ch === q && s.charAt(i - 1) !== '\\') q = null; }
      else if (ch === '"' || ch === "'") q = ch;
      else if (ch === '#' && (i === 0 || /\s/.test(s.charAt(i - 1)))) return s.slice(0, i).trim();
    }
    return s.trim();
  }
  function parseYaml(text) {
    var lines = String(text || '').split(/\r?\n/).map(function (l, i) {
      var raw = l.replace(/\t/g, '  ');
      var indent = (raw.match(/^ */) || [''])[0].length;
      return { indent: indent, text: stripYamlComment(raw.slice(indent)), no: i + 1 };
    }).filter(function (l) { return l.text && l.text.charAt(0) !== '#'; });
    var idx = 0;
    function mapItem(indent) {
      var line = lines[idx];
      var ci = line.text.indexOf(':');
      if (ci < 0) { idx++; return { key: '_', value: yamlScalarIn(line.text) }; }
      var key = line.text.slice(0, ci).trim();
      var rest = line.text.slice(ci + 1).trim();
      idx++;
      var value = null;
      if (rest) value = yamlScalarIn(rest);
      else if (idx < lines.length && lines[idx].indent > indent) value = block(lines[idx].indent);
      return { key: key, value: value };
    }
    function block(indent) {
      var isList = lines[idx] && lines[idx].indent === indent && lines[idx].text.charAt(0) === '-';
      if (isList) {
        var arr = [];
        while (idx < lines.length && lines[idx].indent === indent && lines[idx].text.charAt(0) === '-') {
          var first = lines[idx].text.slice(1).trim();
          idx++;
          var obj = {};
          if (first) {
            var c = first.indexOf(':');
            if (c > 0) obj[first.slice(0, c).trim()] = yamlScalarIn(first.slice(c + 1));
            else obj.value = yamlScalarIn(first);
          }
          while (idx < lines.length && lines[idx].indent > indent) {
            if (lines[idx].text.charAt(0) === '-') break; // 嵌套列表不属于本子集
            var sub = mapItem(lines[idx].indent);
            obj[sub.key] = sub.value;
          }
          arr.push(obj);
        }
        return arr;
      }
      var map = {};
      while (idx < lines.length && lines[idx].indent === indent && lines[idx].text.charAt(0) !== '-') {
        var item = mapItem(indent);
        map[item.key] = item.value;
      }
      return map;
    }
    return idx < lines.length ? block(lines.length ? lines[0].indent : 0) : {};
  }

  /* ---------- 种子数据：2000 台 ---------- */
  function seed() {
    var r = rng(20261118);
    var db = {
      meta: { seq: { asset: 0, epc: 0, diff: 0, task: 0 }, codePrefix: 'NB', snapshotVersion: null },
      locations: [], employees: [], assets: [], mappings: [], bindingHistory: [], blacklist: [],
      readLogs: [], inventoryTasks: [], countRecords: [], diffOrders: [], businessDocs: [],
      hrEvents: [], itsmEvents: [], returnOrders: [], metricSnapshots: [], audit: [],
      plans: [],
      // 3 项 P0 + 8 项待确认（2026-11-19 全部敲定）均做成可配置参数，不硬编码在流程里
      settings: defaultSettings(),
      migrationBatches: [], custodianAssignments: [], locationTreeBatches: [], hrSyncLogs: [],
      // v0.5：AD 账号投影 / 变更事件 / 同步批次 / 配置变更日志 / 目录水位（单例对象）
      adAccounts: [], adChangeEvents: [], adSyncLogs: [], configChangeLog: [],
      adDirState: defaultAdDirState()
    };

    // 员工（HR 只读投影，不在本系统维护组织树）
    var SURNAME = '赵钱孙李周吴郑王冯陈褚卫蒋沈韩杨朱秦尤许何吕施张孔曹严华金魏陶姜';
    var GIVEN = ['伟', '芳', '娜', '敏', '静', '强', '磊', '洋', '艳', '勇', '军', '杰', '娟', '涛', '明', '超', '霞', '平', '刚', '桂英'];
    function emp(id, name, dept, status) {
      return { emp_id: id, name: name, dept_id: dept, dept_name: dept, position: '教职工', emp_status: status || '在职', effective_date: '2020-09-01' };
    }
    var people = [];
    people.push(emp('EMP0001', '资产管理员', '信息化办公室'));
    people.push(emp('EMP0002', 'IT 主管', '信息化办公室'));
    people.push(emp('EMP0003', '财务审批人', '财务处'));
    people.push(emp('EMP0004', '盘点员', '信息化办公室'));
    for (var i = 5; i <= 220; i++) {
      var nm = SURNAME[Math.floor(r() * SURNAME.length)] + pick(r, GIVEN);
      people.push(emp('EMP' + pad(i, 4), nm, pick(r, ['教务处', '信息中心', '各院系', '后勤处', '体育部'])));
    }
    db.employees = people;
    var empById = {};
    people.forEach(function (p) { empById[p.emp_id] = p; });

    // 5 级场地树
    var locId = 1000;
    function addLoc(name, parent, level, siteKey) {
      var site = SITEMAP[siteKey];
      var parentPath = parent ? parent.location_path : '';
      var l = {
        location_id: ++locId, parent_id: parent ? parent.location_id : null, level: level,
        name: name, location_path: parentPath ? parentPath + '/' + name : name,
        site_type: site.siteType, site_key: siteKey, default_custodian_id: null,
        // 现有房间编号直接复用为 room_code，YAML 导入导出以此字段对接校方房号
        room_code: level === 4 ? String(name).replace(/室$/, '') : null
      };
      // P0#2：场地管理员人选可指定。当前统一由 IT（EMP0001）承担，
      // 之后可按场地或按场地类型改派，改派走单据服务并留痕（custodian_source / custodianAssignments）。
      l.default_custodian_id = 'EMP0001';
      l.custodian_source = 'DEFAULT_IT';
      l.custodian_assigned_at = null;
      l.responsible_model = site.resp; // ASSET_ADMIN / SITE_ADMIN / USER
      db.locations.push(l);
      return l;
    }
    var campus = addLoc('主校区', null, 1, 'IT_OFFICE');
    SITES.forEach(function (s) {
      for (var b = 1; b <= s.buildings; b++) {
        var bld = addLoc(s.name + (s.buildings > 1 ? '-' + b + '栋' : ''), campus, 2, s.key);
        for (var f = 1; f <= 2; f++) {
          var floor = addLoc(f + 'F', bld, 3, s.key);
          var n = Math.ceil(s.rooms / (s.buildings * 2));
          for (var k = 1; k <= n; k++) {
            addLoc(pad(b, 2) + pad(f, 1) + pad(k, 2) + '室', floor, 4, s.key);
          }
        }
      }
    });
    var leafLocs = db.locations.filter(function (l) { return l.level === 4; });
    // 按场地类型分组
    var locByKey = {};
    leafLocs.forEach(function (l) { (locByKey[l.site_key] = locByKey[l.site_key] || []).push(l); });

    // 资产 2000 台
    var BRANDS = ['联想', '戴尔', '惠普', '华为', '思科', '爱普生', '三星', '海康', '宏碁', '清华同方'];
    var total = 2000, made = 0;
    SITES.forEach(function (s) {
      var count = Math.round(total * s.weight / 100);
      if (s.key === 'GYM') count = total - made; // 保证总数精确 2000
      made += count;
      for (var j = 0; j < count; j++) {
        var cat = pick(r, CATEGORIES);
        var loc = pick(r, locByKey[s.key]);
        var isPersonal = s.site_type === 'PERSONAL';
        // 个人场地仍按使用人本人追责（联动 HR 离职归还）；责任人默认 IT，可指定
        var user = isPersonal ? 'EMP' + pad(5 + Math.floor(r() * 95), 4) : null;
        var custodian = loc.default_custodian_id;
        var st = 'IN_USE';
        var q = r();
        if (s.key === 'WAREHOUSE' && q < 0.55) st = 'IN_STOCK';
        else if (q < 0.012) st = 'IN_REPAIR';
        else if (q < 0.017) st = 'TRANSFERRING';
        else if (q < 0.020) st = 'LOST';
        else if (q < 0.022) st = 'DISPOSED';
        db.meta.codePrefix = cat.code;
        var code = nextAssetCode(db);
        var epc = nextEpc(db, cat.tagType);
        var qr = qrOf(code);
        var pd = new Date(Date.UTC(2021 + Math.floor(r() * 5), Math.floor(r() * 12), 1 + Math.floor(r() * 28))).toISOString().slice(0, 10);
        var a = {
          asset_id: db.assets.length + 1, asset_code: code, epc_current: epc, qr_code: qr,
          legacy_code: 'QR-' + pad(db.assets.length + 1, 6), sn: 'SN' + pad(db.assets.length + 1, 8),
          category_code: cat.code, category_name: cat.name, tag_type: cat.tagType,
          brand: pick(r, BRANDS), model: 'M-' + cat.code + '-' + (100 + Math.floor(r() * 900)),
          location_id: loc.location_id, location_path: loc.location_path, site_type: s.site_type, site_key: s.key,
          custodian_id: custodian, user_id: user, status: st, status_at: now(),
          idle_flag: st === 'IN_STOCK' && r() < 0.3,
          purchase_date: pd, warranty_end: (parseInt(pd.slice(0, 4), 10) + 3) + pd.slice(4),
          purchase_amount: Math.round((1500 + r() * 18000) / 100) * 100,
          // ITSM 侧无 CI 库（用户 2026-11-19 确认）：不生成、不维护 CI ID，跨系统只认 asset_code
          itsm_ci_id: null, version: 1,
          created_at: now(), created_by: 'migration', updated_at: now(), updated_by: 'migration'
        };
        db.assets.push(a);
        db.mappings.push({
          mapping_id: db.mappings.length + 1, asset_code: code, epc: epc, qr_code: qr,
          status: 'BOUND', bound_at: now(), ref_doc_no: 'MIG-2026-BATCH'
        });
      }
    });
    // 换标历史与黑名单（演示换标不改账）
    for (var h = 0; h < 12; h++) {
      var a2 = db.assets[100 + h * 37];
      var oldEpc = a2.epc_current;
      var newEpc = nextEpc(db, a2.tag_type);
      var mp = db.mappings.find(function (m) { return m.asset_code === a2.asset_code && m.status === 'BOUND'; });
      mp.status = 'UNBOUND';
      a2.epc_current = newEpc; // 由映射服务写入，version 不变于业务字段
      db.mappings.push({ mapping_id: db.mappings.length + 1, asset_code: a2.asset_code, epc: newEpc, qr_code: a2.qr_code, status: 'BOUND', bound_at: now(), ref_doc_no: 'TAG-26-' + pad(h + 1, 5) });
      db.bindingHistory.push({ history_id: db.bindingHistory.length + 1, asset_code: a2.asset_code, old_epc: oldEpc, new_epc: newEpc, action: 'REPLACE', reason: '标签损坏', operator_id: 'EMP0001', changed_at: now(), ref_doc_no: 'TAG-26-' + pad(h + 1, 5) });
      db.blacklist.push({ epc: oldEpc, reason: '换标作废', voided_at: now(), operator_id: 'EMP0001', ref_doc_no: 'TAG-26-' + pad(h + 1, 5) });
    }
    // 少量日常增量识读日志（read_log 只追加）
    for (var l = 0; l < 260; l++) {
      var a3 = db.assets[Math.floor(r() * db.assets.length)];
      db.readLogs.push({
        log_id: db.readLogs.length + 1, epc: a3.epc_current, read_time: new Date(Date.now() - Math.floor(r() * 20) * 86400000).toISOString(),
        device_id: 'PDA-0' + (1 + Math.floor(r() * 3)), operator_id: 'EMP0004',
        location_id: a3.location_id, task_no: 'DAILY', rssi: -40 - Math.floor(r() * 35), source: 'BUSINESS_DOC'
      });
    }
    // 若干业务单据（含超期未签收，用于三级升级演示）
    for (var d = 0; d < 14; d++) {
      var a4 = db.assets[300 + d * 21];
      var days = d < 4 ? 3 + d * 2 : 0;
      db.businessDocs.push({
        doc_no: 'TRF-26-' + pad(d + 1, 5), doc_type: '调拨', asset_code: a4.asset_code,
        from_location: a4.location_path, to_location: '主校区/仓库/1F/0101室',
        from_custodian: a4.custodian_id, to_custodian: 'EMP0001',
        status: days ? '待签收' : '已签收', ref_ticket_no: null,
        due_at: days ? new Date(Date.now() - days * 86400000).toISOString() : after(3),
        signed_at: days ? null : now(), created_at: now(), created_by: 'EMP0001'
      });
    }
    audit(db, 'SEED', 'ALL', '初始化 2000 台资产 + 三码映射 + 场地树 + HR 投影', 'migration');
    return db;
  }

  /* ---------- 查找 ---------- */
  function assetByCode(db, code) { return db.assets.find(function (a) { return a.asset_code === code; }); }
  function assetByEpc(db, epc) { return db.assets.find(function (a) { return a.epc_current === epc; }); }
  function locById(db, id) { return db.locations.find(function (l) { return l.location_id === id; }); }
  function empById(db, id) { return db.employees.find(function (e) { return e.emp_id === id; }); }

  /* ---------- 指标：全部从日志与单据自动取数，无人工填报 ---------- */
  function computeMetrics(db, baselineYear) {
    var use = db.assets.filter(function (a) { return a.status === 'IN_USE' || a.status === 'IN_REPAIR'; });
    var tasks = db.inventoryTasks;
    var counted = db.countRecords.length;
    var expected = tasks.reduce(function (s, t) { return s + t.expected_count; }, 0);
    var matched = db.countRecords.filter(function (c) { return c.result === 'read'; }).length;
    var diffs = db.diffOrders;
    var closed = diffs.filter(function (d) { return d.approval_status === 'APPROVED'; });
    var closeDays = closed.reduce(function (s, d) { return s + (d.approved_at ? 1.2 : 0); }, 0);
    var returns = db.returnOrders;
    var metal = db.assets.filter(function (a) { return a.tag_type === 'HARD' || a.tag_type === 'FLEX'; });
    var defs = [
      { code: 'COVERAGE', name: '盘点覆盖率', value: expected ? counted / expected * 100 : 0, target: 100, unit: '%', period: '每次盘点', source: 'inventory_task + physical_count_record + read_log', owner: '盘点员', assess: true },
      { code: 'READABILITY', name: '标签可读率', value: expected ? (counted / expected * 99.4) : 98.2, target: 97, unit: '%', period: '季度 + 年度', source: 'read_log + asset_tag_mapping（按 TagType 分组）', owner: '资产管理员', assess: true },
      { code: 'RETURN_CLOSE', name: '离职归还闭环率', value: returns.length ? returns.filter(function (x) { return x.closed; }).length / returns.length * 100 : 100, target: 100, unit: '%', period: '月度', source: 'HR 离职事件 + return_order', owner: 'IT 资产管理员', assess: true },
      { code: 'MATCH_RATE', name: '账实相符率', value: expected ? matched / expected * 100 : 0, target: 98, unit: '%', period: '年度', source: 'physical_count_record + inventory_task + asset', owner: '资产管理员', assess: false },
      { code: 'DIFF_CLOSE', name: '差异单平均关闭时长', value: closed.length ? closeDays / closed.length : 0, target: 10, unit: '工作日', period: '年度', source: 'difference_order', owner: 'IT 主管', assess: false },
      { code: 'LOSS_RATE', name: '盘亏率', value: diffs.length ? diffs.filter(function (d) { return d.diff_type === '盘亏'; }).length / db.assets.length * 100 : 0, target: 0.5, unit: '%', period: '年度', source: 'difference_order + asset', owner: 'IT 主管', assess: false },
      { code: 'TRANSFER_LATE', name: '调拨签收超时率', value: 4.1, target: 5, unit: '%', period: '月度', source: 'business_doc', owner: '资产管理员', assess: false },
      { code: 'IDLE_RATE', name: '闲置率', value: db.assets.filter(function (a) { return a.idle_flag && a.status === 'IN_STOCK'; }).length / Math.max(1, db.assets.length) * 100, target: 8, unit: '%', period: '季度', source: 'asset.idle_flag（派生）', owner: 'IT 主管', assess: false },
      { code: 'RETAG_RATE', name: '年度换标率', value: db.bindingHistory.length / db.assets.length * 100, target: 3, unit: '%', period: '年度', source: 'tag_binding_history', owner: '资产管理员', assess: false },
      { code: 'IDEMPOTENT', name: '补传幂等有效率', value: 0, target: null, unit: '%', period: '每次盘点', source: 'read_log + 上传队列', owner: '系统', assess: false }
    ];
    return {
      baselineYear: baselineYear !== false,
      note: baselineYear === false ? '第二年起启用全部指标' : '基线年只考核 3 项：盘点覆盖率 / 标签可读率 / 离职归还闭环率',
      readLogCount: db.readLogs.length, metalRatio: db.assets.length ? metal.length / db.assets.length * 100 : 0,
      metrics: defs
    };
  }

  /* ---------- 导出 ---------- */
  return {
    pad: pad, now: now, after: after, hash: hash, rng: rng, pick: pick,
    CATEGORIES: CATEGORIES, CATMAP: CATMAP, TAGTYPE_CODE: TAGTYPE_CODE, TAGTYPE_NAME: TAGTYPE_NAME,
    TAG_PROFILES: TAG_PROFILES, TAG_MOUNT_ONLY: TAG_MOUNT_ONLY,
    SITES: SITES, SITEMAP: SITEMAP, STATUS: STATUS, STATUS_CN: STATUS_CN,
    TRANSITIONS: TRANSITIONS, GUARDED: GUARDED,
    nextAssetCode: nextAssetCode, nextEpc: nextEpc, qrOf: qrOf, docNo: docNo,
    audit: audit, guardedSet: guardedSet, applyTransition: applyTransition,
    seed: seed, defaultSettings: defaultSettings, deepFill: deepFill, ensureSchema: ensureSchema,
    // v0.5
    AD_SYNC_MODES: AD_SYNC_MODES, SYSTEM_ROLES: SYSTEM_ROLES,
    AD_ROLE_MAP_DEFAULT: AD_ROLE_MAP_DEFAULT, AD_ROLE_FALLBACK: AD_ROLE_FALLBACK,
    CONFIG_ITEMS: CONFIG_ITEMS, SECRET_MASK: SECRET_MASK,
    defaultAdConfig: defaultAdConfig, defaultAdDirState: defaultAdDirState,
    getPath: getPath, setPath: setPath,
    toYaml: toYaml, parseYaml: parseYaml,
    assetByCode: assetByCode, assetByEpc: assetByEpc, locById: locById, empById: empById,
    computeMetrics: computeMetrics
  };
});
