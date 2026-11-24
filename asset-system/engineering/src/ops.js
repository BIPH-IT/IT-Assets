/* =============================================================================
 * 工程化端点 /api/ops/*（I2 / I3 / I4）
 * 领域层业务规则一律仍走 AssetAPI.handle；这里只做设备、POC、PDA、调度、
 * 指标视图、报表、集成适配器、死信、并行期与迁移 ETL 的工程编排。
 * ============================================================================= */
'use strict';
const path = require('path');
const API = require('../../public/api.js');
const { withDomain, runOnce } = require('./scheduler.js');
const report = require('./report.js');
const etl = require('./etl.js');
const hr = require('./adapters/hr.js');
const itsm = require('./adapters/itsm.js');
const pda = require('./adapters/pda.js');
const ad = require('./adapters/ad.js');

function ok(data) { return { status: 200, data: data }; }
function bad(status, message) { return { status: status, data: { error: true, message: message } }; }
function deliver(store) {
  return function (method, p, body) { return withDomain(store, method, p, body); };
}
async function readAdCfg(store) {
  const rows = await store.query("SELECT payload FROM system_state WHERE key='settings'");
  if (!rows.length) return null;
  const s = typeof rows[0].payload === 'string' ? JSON.parse(rows[0].payload) : rows[0].payload;
  return (s && s.identity && s.identity.ad) || null;
}
async function readAdState(store) {
  const rows = await store.query("SELECT payload FROM system_state WHERE key='ad_dir_state'");
  if (!rows.length) return {};
  return typeof rows[0].payload === 'string' ? JSON.parse(rows[0].payload) : rows[0].payload;
}
function toAdEvents(entries, tag) {
  return entries.map(function (e) {
    return {
      event_id: tag + '|' + (e.object_guid || e.employee_id) + '|' + e.usn,
      object_guid: e.object_guid, usn: e.usn, change_type: e.change_type || 'UPSERT',
      employee_id: e.employee_id, sAMAccountName: e.sAMAccountName, displayName: e.displayName,
      dn: e.dn, memberOf: e.memberOf, userAccountControl: e.userAccountControl,
      whenChanged: e.whenChanged || new Date().toISOString()
    };
  });
}

const DEVICES = [
  { device_id: 'PDA-01', kind: 'PDA', model: 'UHF 手持机 #1', station: 'IT 办公室' },
  { device_id: 'PDA-02', kind: 'PDA', model: 'UHF 手持机 #2', station: '仓库' },
  { device_id: 'ISSUER-01', kind: 'ISSUER', model: 'UHF 发卡/打印写入器', station: 'IT 办公室' },
  { device_id: 'PRINTER-01', kind: 'PRINTER', model: 'RFID 标签打印机', station: 'IT 办公室' }
];

async function seedDevices(store) {
  for (const d of DEVICES) {
    await store.run('INSERT INTO device_registry (device_id,kind,model,status,station,note) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (device_id) DO NOTHING',
      [d.device_id, d.kind, d.model, 'PENDING', d.station, 'I2 启动前到位登记']);
  }
  const s = await store.query("SELECT payload FROM system_state WHERE key='settings'");
  if (s.length) {
    const cfg = typeof s[0].payload === 'string' ? JSON.parse(s[0].payload) : s[0].payload;
    cfg.procurement = Object.assign({}, cfg.procurement, { pdaQty: pda.PDA_QTY, pdaDeviceIds: pda.DEVICE_IDS, gate: 'I2 启动前', decidedBy: '用户 2026-11-19 敲定 PDA 数量 2 台' });
    await store.run('UPDATE system_state SET payload=$1::jsonb, updated_at=now() WHERE key=$2', [JSON.stringify(cfg), 'settings']);
  }
  return DEVICES.length;
}

async function i2Gate(store) {
  const devs = await store.query('SELECT device_id,kind,status,arrived_at,station FROM device_registry ORDER BY device_id');
  const pocs = await store.query('SELECT tag_group, site_key, sample_count, read_count, adhesion_72h, mount_method FROM poc_record');
  const groups = {};
  pocs.forEach(function (r) {
    const k = r.tag_group + '|' + r.site_key;
    if (!groups[k]) groups[k] = { sample: 0, read: 0, adhesion: true };
    groups[k].sample += Number(r.sample_count);
    groups[k].read += Number(r.read_count);
    groups[k].adhesion = groups[k].adhesion && !!r.adhesion_72h;
  });
  const passed = Object.keys(groups).filter(function (k) {
    const g = groups[k]; return g.sample >= 10 && g.read / g.sample * 100 >= 99 && g.adhesion;
  }).length;
  const devicesArrived = devs.filter(d => d.status === 'ARRIVED').length;
  const pdaCount = devs.filter(d => d.kind === 'PDA').length;
  return {
    go: devicesArrived === devs.length && passed >= 21 && pdaCount === pda.PDA_QTY,
    pdaQty: pdaCount, expectedPdaQty: pda.PDA_QTY, devicesArrived: devicesArrived, deviceTotal: devs.length,
    pocGroups: Object.keys(groups).length, pocPassed: passed, pocRequired: 21,
    checklist: [
      { item: 'PDA 数量 = 2 台', go: pdaCount === pda.PDA_QTY },
      { item: 'PDA / 发卡器 / 打印机全部到位登记', go: devicesArrived === devs.length },
      { item: '3 组标签 × 7 类场地 POC 可读率 ≥99% 且 72h 无脱落', go: passed >= 21 },
      { item: '标签仅表面背胶粘贴（禁止打孔/螺丝/扎带）', go: !pocs.some(r => r.mount_method && r.mount_method !== 'ADHESIVE_ONLY') }
    ],
    devices: devs
  };
}

async function handle(store, method, fullPath, body, ctx) {
  const u = new URL(fullPath, 'http://localhost');
  const p = u.pathname, seg = p.split('/').filter(Boolean);
  const who = (ctx && ctx.actor) || 'SYSTEM';
  const role = (ctx && ctx.role) || '';

  /* ---------------- I2：设备 / POC / PDA ---------------- */
  if (method === 'GET' && p === '/api/ops/devices') return ok(await store.query('SELECT * FROM device_registry ORDER BY device_id'));
  if (method === 'PUT' && seg[2] === 'devices' && seg[3]) {
    if (role !== '资产管理员' && role !== 'IT 主管' && role !== 'SERVICE') return bad(403, '设备到位登记仅限资产管理员 / IT 主管');
    const id = decodeURIComponent(seg[3]);
    const status = body.status || 'ARRIVED';
    if (['PENDING', 'ARRIVED', 'RETIRED'].indexOf(status) < 0) return bad(422, '非法设备状态');
    const n = await store.run('UPDATE device_registry SET status=$1, arrived_at=CASE WHEN $1=\'ARRIVED\' THEN COALESCE(arrived_at, now()) ELSE arrived_at END, note=$2 WHERE device_id=$3',
      [status, body.note || '', id]);
    if (!n) return bad(404, '设备未登记：' + id);
    return ok({ device_id: id, status: status, note: 'I2 准入门槛已更新' });
  }
  if (method === 'GET' && p === '/api/ops/i2-gate') return ok(await i2Gate(store));
  if (method === 'POST' && p === '/api/ops/poc') {
    const records = body.records || (body.tag_group ? [body] : []);
    if (!records.length) return bad(422, '缺少 POC 记录');
    if (records.some(r => (r.mount_method || 'ADHESIVE_ONLY') !== 'ADHESIVE_ONLY')) return bad(422, '标签只能表面背胶粘贴，禁止打孔/螺丝/扎带');
    const batch = body.batch_no || 'POC-' + Date.now();
    let n = 0;
    for (const r of records) {
      if (['HARD_ADHESIVE', 'FLEX_ADHESIVE', 'PLAIN_ADHESIVE'].indexOf(r.tag_group) < 0) return bad(422, '非法标签分组：' + r.tag_group);
      await store.run('INSERT INTO poc_record (batch_no,tag_group,site_key,sample_count,read_count,mount_method,adhesion_72h,rssi_avg,operator_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [batch, r.tag_group, r.site_key, Number(r.sample_count), Number(r.read_count), 'ADHESIVE_ONLY', !!r.adhesion_72h, r.rssi_avg || null, who]);
      n++;
    }
    return ok({ batch_no: batch, inserted: n, gate: await i2Gate(store) });
  }
  if (method === 'GET' && p === '/api/ops/poc/summary') {
    const rows = await store.query('SELECT tag_group, site_key, SUM(sample_count)::int sample, SUM(read_count)::int read, bool_and(adhesion_72h) adhesion FROM poc_record GROUP BY tag_group,site_key ORDER BY tag_group,site_key');
    return ok({ groups: rows, go: await i2Gate(store) });
  }
  if (method === 'GET' && p === '/api/ops/pda/time') return ok({ server_time: new Date().toISOString(), max_skew_ms: pda.MAX_SKEW_MS, pda_qty: pda.PDA_QTY, device_ids: pda.DEVICE_IDS });
  if (method === 'POST' && p === '/api/ops/pda/package-check') {
    const r = pda.checkPackage(body);
    return r.go ? ok(r) : bad(r.reason.indexOf('checksum') >= 0 ? 422 : 423, r.reason);
  }
  if (method === 'POST' && p === '/api/ops/pda/photo') {
    const id = body.photo_id || 'PHOTO-' + Date.now();
    await store.run('INSERT INTO pda_photo (photo_id,task_no,asset_code,path,bytes) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (photo_id) DO NOTHING',
      [id, body.task_no, body.asset_code || null, body.path || ('nas://photos/' + id + '.jpg'), body.bytes || 0]);
    return ok({ photo_id: id, channel: 'INDEPENDENT', note: '照片独立于识读数据，失败不阻塞回传' });
  }
  if (method === 'GET' && p === '/api/ops/pda/offline-schema') {
    return ok({ file: 'engineering/db/pda_offline.sql', pda_qty: pda.PDA_QTY, note: 'PDA 端 SQLite 离线库，含 idem_key / upload_queue / receipt' });
  }

  /* ---------------- I3：指标 / 报表 / 调度 ---------------- */
  if (method === 'GET' && p === '/api/ops/metrics/sql') {
    const defs = await store.query('SELECT * FROM metric_definition ORDER BY code');
    const metrics = [];
    for (const d of defs) {
      let value = null;
      try { const r = await store.query('SELECT * FROM "' + d.source_view + '"'); value = r.length ? r[0].value : null; }
      catch (e) { value = null; }
      metrics.push({ code: d.code, name: d.name, value: value, unit: d.unit, target: d.target, period: d.period, owner: d.owner, source_view: d.source_view, assess_baseline: d.assess_baseline });
    }
    return ok({ metrics: metrics, baselineAssessed: metrics.filter(m => m.assess_baseline).map(m => m.code), note: '全部从 SQL 视图自动取数，系统无人工填报入口' });
  }
  if (method === 'GET' && p === '/api/ops/dashboard') return ok(await report.dashboard(store));
  if (method === 'GET' && p === '/api/ops/reports') return ok(await report.list(store));
  if (method === 'GET' && seg[2] === 'reports' && seg[4] === 'export') return report.exportReport(store, seg[3], who);
  if (method === 'POST' && p === '/api/ops/scheduler/run') return ok(await runOnce(store, body.job));
  if (method === 'GET' && p === '/api/ops/scheduler/status') {
    return ok({ jobs: require('./scheduler.js').JOBS, recent: await store.query('SELECT job,status,ran_at,detail FROM schedule_log ORDER BY id DESC LIMIT 20') });
  }

  /* ---------------- I4：集成 / 死信 / 并行 / 迁移 ---------------- */
  if (method === 'POST' && p === '/api/ops/integrations/hr/pull') {
    const cfgRows = await store.query("SELECT payload FROM system_state WHERE key='settings'");
    const settings = cfgRows.length ? (typeof cfgRows[0].payload === 'string' ? JSON.parse(cfgRows[0].payload) : cfgRows[0].payload) : {};
    const pulled = await hr.pull(settings, sql => store.query(sql));
    const sync = await deliver(store)('POST', '/api/integrations/hr/sync', { batchNo: body.batchNo || 'HR-ADAPTER-' + Date.now(), actor: who });
    return ok({ mode: pulled.mode, ok: pulled.ok, transport: pulled.transport, employees: pulled.employees.length, events: pulled.events.length, domainSync: sync.status, writebackToHr: false, note: pulled.ok ? '单向只读' : '失败回退本地 employee_ref，不阻塞业务' });
  }
  /* ---------------- v0.5：AD 域控实时同步运维端点 ---------------- */
  if (method === 'GET' && p === '/api/ops/integrations/ad/directory') {
    if (role !== '超级管理员' && role !== 'SERVICE' && role !== 'IT 主管') return bad(403, '影子目录仅超管 / IT 主管 / 内部通道可查看');
    const cfg = await readAdCfg(store);
    if (cfg && cfg.server && cfg.server.transport !== 'MOCK') return bad(409, '仅 MOCK 联调模式可查看影子目录');
    return ok({ transport: 'MOCK', rows: ad.MOCK_DIRECTORY, total: ad.MOCK_DIRECTORY.length,
      note: '本地确定性影子目录（POC），不是真实 AD 域控数据；生产切换 LDAPS 后此端点返回 409' });
  }
  if (method === 'GET' && p === '/api/ops/integrations/ad/status') {
    const cfg = await readAdCfg(store), st = await readAdState(store);
    const accounts = await store.query('SELECT emp_id,role,active,source,ad_object_guid FROM app_user ORDER BY emp_id');
    const events = await store.query('SELECT count(*)::int n FROM ad_change_event');
    const syncs = await store.query('SELECT count(*)::int n FROM ad_sync_log');
    return ok({
      syncMode: cfg ? cfg.syncMode : null, transport: cfg ? cfg.server.transport : null,
      realtimeSlaSec: cfg ? cfg.realtimeSlaSec : null, state: st,
      adAccountRows: accounts.filter(a => a.source === 'AD').length,
      changeEvents: events[0].n, syncBatches: syncs[0].n,
      writebackToAd: false, passwordSync: false,
      notifyOid: ad.NOTIFY_OID, dirsyncOid: ad.DIRSYNC_OID,
      note: 'AD 只写账号列；HR 组织字段归 employee_ref，互不覆盖'
    });
  }
  if (method === 'POST' && p === '/api/ops/integrations/ad/pull') {
    const cfg = await readAdCfg(store);
    if (!cfg) return bad(503, 'AD 配置缺失，请由超级管理员先完成配置');
    const st = await readAdState(store);
    const pulled = cfg.syncMode === 'FULL_ONLY'
      ? await ad.fullReconcile(cfg)
      : await ad.pullDelta(cfg, st.usnHighWater || 0);
    if (!pulled.ok) {
      await store.run("INSERT INTO dead_letter (channel,event_id,payload,error) VALUES ('AD',$1,$2::jsonb,$3) ON CONFLICT DO NOTHING",
        ['AD-PULL-' + Date.now(), JSON.stringify({ hwm: st.usnHighWater || 0 }), pulled.error || 'UNKNOWN']);
      return bad(503, 'AD 拉取失败，已回退本地账号缓存并写入死信：' + (pulled.error || 'UNKNOWN'));
    }
    const batch = 'AD-' + (pulled.mode || 'DELTA') + '-' + Date.now();
    const evts = toAdEvents(pulled.entries, batch);
    let domain = { status: 200, data: { accepted: 0 } };
    if (evts.length) domain = await deliver(store)('POST', '/api/integrations/ad/events', { events: evts, actor: 'SERVICE' });
    const sync = await deliver(store)('POST', '/api/integrations/ad/sync',
      { batchNo: batch, mode: cfg.syncMode, entries: pulled.entries, transport: pulled.transport, actor: 'SERVICE' });
    const prov = await ad.provision(store, pulled.entries, cfg);
    return ok({
      ok: true, transport: pulled.transport, mode: pulled.mode, batchNo: batch,
      entries: pulled.entries.length, maxUsn: pulled.maxUsn,
      domain: { status: domain.status, accepted: (domain.data && domain.data.accepted) || 0 },
      syncBatch: sync.status, provisioned: prov.upserted, skippedProtected: prov.skippedProtected,
      passwordHash: prov.passwordHash, writebackToAd: false,
      note: pulled.note || '单向只读；失败回退本地账号缓存，不阻塞业务'
    });
  }
  if (method === 'POST' && p === '/api/ops/integrations/ad/reconcile') {
    const cfg = await readAdCfg(store);
    if (!cfg) return bad(503, 'AD 配置缺失');
    const all = await ad.fullReconcile(cfg);
    if (!all.ok) return bad(503, '全量对账失败：' + all.error);
    const batch = 'AD-FULL-' + Date.now();
    const domain = await deliver(store)('POST', '/api/integrations/ad/events',
      { events: toAdEvents(all.entries, batch), actor: 'SERVICE' });
    await deliver(store)('POST', '/api/integrations/ad/sync',
      { batchNo: batch, mode: 'FULL_ONLY', entries: all.entries, transport: all.transport, actor: 'SERVICE' });
    const prov = await ad.provision(store, all.entries, cfg);
    return ok({ ok: true, batchNo: batch, transport: all.transport, rows: all.entries.length,
      domain: domain.status, provisioned: prov.upserted, note: '全量对账修复漏事件；AD 删除仅软停用本地账号' });
  }
  if (method === 'GET' && p === '/api/ops/integrations/itsm/asset') {
    const a = await itsm.queryAsset(store, u.searchParams.get('code') || '');
    return a ? ok(a) : bad(404, '资产不存在（仅按 asset_code 查询，无 CI 库）');
  }
  if (method === 'POST' && p === '/api/ops/integrations/itsm/push') {
    return itsm.accept(store, body, deliver(store));
  }
  if (method === 'GET' && p === '/api/ops/dead-letters') return ok(await store.query('SELECT * FROM dead_letter ORDER BY id DESC LIMIT 100'));
  if (method === 'POST' && p === '/api/ops/dead-letters/replay') {
    const rows = await store.query('SELECT * FROM dead_letter WHERE id=$1', [Number(body.id)]);
    if (!rows.length) return bad(404, '死信不存在');
    const d = rows[0], payload = typeof d.payload === 'string' ? JSON.parse(d.payload) : d.payload;
    let out;
    try {
      out = await deliver(store)('POST', d.channel === 'HR' ? '/api/integrations/hr/events' : '/api/integrations/itsm/events', payload);
      await store.run('UPDATE dead_letter SET replayed_at=now(), attempts=attempts+1 WHERE id=$1', [d.id]);
    } catch (e) { return bad(503, '重放失败：' + e.message); }
    return ok({ id: d.id, channel: d.channel, replayed: true, status: out.status });
  }
  if (method === 'POST' && p === '/api/ops/parallel/check') {
    const rows = body.rows || [];
    if (!rows.length) return bad(422, '缺少旧系统导出行');
    const batch = body.batch_no || 'PAR-' + Date.now();
    let diffs = 0;
    for (const r of rows) {
      const cur = await store.query('SELECT asset_code, status FROM v_asset WHERE asset_code=$1 OR legacy_code=$1', [r.asset_code || r.legacy_code]);
      if (!cur.length) {
        const n = await store.run('INSERT INTO parallel_diff (batch_no,asset_code,legacy_code,diff_type,detail) VALUES ($1,$2,$3,$4,$5::jsonb) ON CONFLICT DO NOTHING',
          [batch, r.asset_code || r.legacy_code, r.legacy_code || null, 'ONLY_IN_LEGACY', JSON.stringify(r)]);
        diffs += n;
      }
    }
    return ok({ batch_no: batch, checked: rows.length, differences: diffs, policy: '只读比对 / 长期并行 / 差异归零后由 IT 主管评估下线' });
  }
  if (method === 'GET' && p === '/api/ops/parallel/diff') {
    const batch = u.searchParams.get('batch');
    return ok(await store.query('SELECT * FROM parallel_diff' + (batch ? ' WHERE batch_no=$1' : '') + ' ORDER BY id DESC LIMIT 200', batch ? [batch] : []));
  }
  if (method === 'POST' && p === '/api/ops/migration/etl') {
    const r = await etl.runPlan(store, { apply: !!body.apply, file: body.file, batchId: body.batchId });
    if (r.go) return ok(r);
    const failed = r.stages.find(s => !s.go);
    return { status: 422, data: Object.assign({ error: true, go: false, message: '迁移 Go/No-Go 未通过：' + (failed ? failed.stage : '未知阶段') }, { report: r }) };
  }
  if (method === 'GET' && p === '/api/ops/migration/etl') return ok(await etl.runPlan(store, { apply: false }));

  /* ---------------- 工程状态总览 ---------------- */
  if (method === 'GET' && p === '/api/ops/engineering/status') {
    const tables = await store.query("SELECT count(*)::int n FROM pg_tables WHERE schemaname='asset'");
    const views = await store.query("SELECT count(*)::int n FROM pg_views WHERE schemaname='asset'");
    const parts = await store.query("SELECT count(*)::int n FROM pg_tables WHERE schemaname='asset' AND tablename LIKE 'read_log_%'");
    const users = await store.query('SELECT count(*)::int n FROM app_user');
    const dev = await store.query('SELECT count(*)::int n FROM device_registry');
    const letters = await store.query('SELECT count(*)::int n FROM dead_letter WHERE replayed_at IS NULL');
    const reports = await store.query('SELECT count(*)::int n FROM report_definition');
    const schedules = await store.query('SELECT count(*)::int n FROM schedule_log');
    const cfg = await readAdCfg(store);
    const adAcc = await store.query('SELECT count(*)::int n FROM ad_account');
    const adEvt = await store.query('SELECT count(*)::int n FROM ad_change_event');
    const cfgLogs = await store.query('SELECT count(*)::int n FROM config_change_log');
    return ok({
      driver: store.driver.kind, engine: 'pg', version: '2.1.0', pdaQty: pda.PDA_QTY,
      I1: { status: 'DONE', sqlTables: tables[0].n, views: views[0].n, readLogPartitions: parts[0].n, rbacUsers: users[0].n, optimisticLock: true, guardedFieldTrigger: true, roles: require('./rbac.js').ROLES.length },
      I2: { status: 'READY_FOR_HARDWARE', devices: dev[0].n, gate: await i2Gate(store), sdk: 'RfidReaderAdapter 接口已定义，待厂商 SDK 注入', offlineSchema: 'engineering/db/pda_offline.sql' },
      I3: { status: 'DONE', reports: reports[0].n, metrics: 12, scheduledJobs: require('./scheduler.js').JOBS.length, scheduleRuns: schedules[0].n },
      I4: { status: 'READY_FOR_JOINT_TEST', hrModes: hr.MODES, itsmPrimaryKey: 'asset_code', deadLetters: letters[0].n, parallel: '长期并行 / 只读 / 无下线时点', migration: '五阶段 Go-No-Go ETL' },
      v05: {
        status: 'IMPLEMENTED', adSyncMode: cfg ? cfg.syncMode : null, adTransport: cfg ? cfg.server.transport : null,
        adModes: require('../../public/core.js').AD_SYNC_MODES.map(m => m.code),
        superAdmin: 'admin（LOCAL_BOOTSTRAP / protected / 首登强制改密）',
        configItems: require('../../public/core.js').CONFIG_ITEMS.length,
        adAccounts: adAcc[0].n, adChangeEvents: adEvt[0].n, configChangeLogs: cfgLogs[0].n,
        writebackToAd: false, passwordSync: false,
        boundary: 'AD 只写账号列；HR 只写组织列'
      },
      boundaries: ['未做真实 RFID SDK 与 PDA App', '未做真实 HR / ITSM / AD 域控系统联调（适配器与契约已就绪）',
        '未安装 ldapts，生产需 npm i ldapts 并配置 LDAPS/636', '门禁无任何接口/表字段/定时任务']
    });
  }

  return bad(404, '未知工程端点：' + method + ' ' + p);
}

module.exports = { DEVICES, seedDevices, i2Gate, handle };
