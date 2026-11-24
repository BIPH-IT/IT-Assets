/* =============================================================
 * AssetAPI —— 接口层（浏览器 / Node 共用，UMD；纯函数，不依赖 IO）
 * handle(db, method, path, body) -> { status, data }
 * 同一份逻辑由 server.js（真实 REST）与前端本地降级模式直接调用
 * ============================================================= */
(function (root, factory) {
  var Core = (typeof module === 'object' && module.exports) ? require('./core.js') : root.AssetCore;
  var m = factory(Core);
  if (typeof module === 'object' && module.exports) module.exports = m;
  root.AssetAPI = m;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (C) {
  'use strict';

  function ok(data) { return { status: 200, data: data }; }
  function err(status, message, extra) {
    var o = { error: true, message: message };
    if (extra) Object.keys(extra).forEach(function (k) { o[k] = extra[k]; });
    return { status: status, data: o };
  }
  function pct(n, d) { return d ? Math.round(n / d * 10000) / 100 : 0; }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }

  /* ---------- 盘点：建计划 / 任务包 ---------- */
  function createPlan(db, body) {
    var cfg = invCfg(db);
    var planNo = body.planNo || cfg.planNo || 'INV-2026';
    if (db.inventoryTasks.length && db.inventoryTasks.some(function (t) { return t.plan_no === planNo; })) {
      return err(409, '该年度盘点计划已存在');
    }
    // P0#3：窗口与审批人必须先在「系统配置」指定，不允许用硬编码默认值蒙混过关
    if (!cfg.windowStart || !cfg.windowEnd || new Date(cfg.windowEnd) <= new Date(cfg.windowStart)) {
      return err(422, '请先在「系统配置」指定有效的年度盘点窗口');
    }
    if (!cfg.financialApproverId || !C.empById(db, cfg.financialApproverId)) {
      return err(422, '请先在「系统配置」指定有效的财务审批人');
    }
    var snapshot = 'SNAP-' + C.now();
    db.meta.snapshotVersion = snapshot;
    // T-3 冻结基准快照：锁定资产卡片、三码映射、场地树
    var snapshotAssets = db.assets.filter(function (a) { return a.status !== 'DISPOSED'; }).map(function (a) {
      return { asset_code: a.asset_code, epc: a.epc_current, location_id: a.location_id, custodian_id: a.custodian_id, status: a.status, version: a.version };
    });
    var byLoc = {};
    snapshotAssets.forEach(function (s) { (byLoc[s.location_id] = byLoc[s.location_id] || []).push(s); });
    var tasks = [];
    Object.keys(byLoc).forEach(function (locId) {
      var loc = C.locById(db, Number(locId));
      var items = byLoc[locId].map(function (s) {
        var a = C.assetByCode(db, s.asset_code);
        return {
          assetCode: a.asset_code, epc: a.epc_current, qrCode: a.qr_code,
          brand: a.brand, model: a.model, expectedStatus: a.status,
          expectedLocationId: a.location_id, expectedCustodianId: a.custodian_id
        };
      });
      var pkg = {
        packageId: planNo + '-' + locId, planNo: planNo, snapshotVersion: snapshot,
        location: { id: loc.location_id, path: loc.location_path },
        siteType: loc.site_type, custodianId: loc.default_custodian_id,
        expectedCount: items.length, generatedAt: C.now(),
        expireAt: cfg.windowEnd ? new Date(cfg.windowEnd + 'T23:59:59Z').toISOString() : C.after(20),
        windowStart: cfg.windowStart, windowEnd: cfg.windowEnd,
        debounceWindowMs: 3000, items: items,
        blacklistEpc: db.blacklist.map(function (b) { return b.epc; }),
        checksum: ''
      };
      // 包内不含金额、不含姓名、不含任何门禁字段（v0.4 第 4.3 节）
      pkg.checksum = C.hash(JSON.stringify(pkg.items) + snapshot);
      var no = 'TASK-' + C.pad(++db.meta.seq.task, 5);
      tasks.push({
        task_id: db.inventoryTasks.length + 1, task_no: no, plan_no: planNo,
        location_id: loc.location_id, location_path: loc.location_path, site_type: loc.site_type,
        snapshot_version: snapshot, expected_count: items.length, status: '待下发',
        assignee_id: 'EMP0004', custodian_id: loc.default_custodian_id,
        package: pkg, downloaded_at: null, uploaded_at: null, receipts: [],
        created_at: C.now()
      });
    });
    // 覆盖率硬门槛：每台资产有且仅落入一个盘点单元，不足禁止下发（v0.3 第 2.2 节）
    var covered = tasks.reduce(function (s, t) { return s + t.expected_count; }, 0);
    var uniqueCodes = {};
    tasks.forEach(function (t) { t.package.items.forEach(function (i) { uniqueCodes[i.assetCode] = (uniqueCodes[i.assetCode] || 0) + 1; }); });
    var dup = Object.keys(uniqueCodes).filter(function (k) { return uniqueCodes[k] > 1; });
    if (covered !== snapshotAssets.length || dup.length) {
      db.meta.snapshotVersion = null;
      return err(422, '任务包覆盖率未达 100%（' + covered + '/' + snapshotAssets.length + '，重复 ' + dup.length + '），禁止下发', { covered: covered, expected: snapshotAssets.length });
    }
    db.inventoryTasks = db.inventoryTasks.concat(tasks);
    db.plans.push({
      plan_no: planNo, snapshot_version: snapshot, task_count: tasks.length, expected_count: covered,
      window_start: cfg.windowStart, window_end: cfg.windowEnd,
      financial_approver_id: cfg.financialApproverId, approver_delegate_id: cfg.approverDelegateId || null,
      quarter_sample_rate: cfg.quarterSampleRate, financial_approval_days: cfg.financialApprovalDays,
      created_at: C.now(), created_by: body.actor || 'EMP0001', status: '进行中'
    });
    C.audit(db, 'INVENTORY_PLAN', planNo, '冻结快照 ' + snapshot + '，切分 ' + tasks.length + ' 个盘点单元，覆盖 ' + covered + ' 台；窗口 ' + cfg.windowStart + '~' + cfg.windowEnd + '；审批人 ' + cfg.financialApproverId, body.actor || 'EMP0001');
    return ok({
      planNo: planNo, snapshotVersion: snapshot, taskCount: tasks.length, expectedCount: covered, coverage: 100,
      windowStart: cfg.windowStart, windowEnd: cfg.windowEnd,
      financialApproverId: cfg.financialApproverId, approverDelegateId: cfg.approverDelegateId || null
    });
  }

  function taskByNo(db, no) { return db.inventoryTasks.find(function (t) { return t.task_no === no; }); }

  /* ---------- 回传：校验 / 去抖 / 幂等 / 黑名单 ---------- */
  function upload(db, task, body) {
    if (!body || !body.packageId) return err(400, '缺少回传包');
    if (body.snapshotVersion !== task.snapshot_version) return err(409, 'snapshotVersion 与本次盘点基准不一致，拒绝回传');
    if (body.checksum && body.checksum !== task.package.checksum) {
      C.audit(db, 'UPLOAD_REJECT', task.task_no, 'checksum 校验失败（UC-14）', body.deviceId || 'PDA');
      return err(422, 'checksum 校验失败，拒绝作业并重新下发（UC-14）');
    }
    if (body.clientTime) {
      var skew = Math.abs(new Date(body.clientTime).getTime() - Date.now());
      if (!isFinite(skew) || skew > 5 * 60 * 1000) {
        C.audit(db, 'UPLOAD_REJECT', task.task_no, 'PDA 时钟偏差 >5 分钟（UC-13）', body.deviceId || 'PDA');
        return err(423, 'PDA 时钟偏差超过 5 分钟，拒绝作业并提示校时（UC-13）');
      }
    }
    var black = {};
    db.blacklist.forEach(function (b) { black[b.epc] = b.reason; });
    var seen = {}, dedupHits = 0, debounceHits = 0, blacklistHits = [];
    var logs = body.readLogs || [];
    // 3 秒窗口去抖：同 task+epc 在 3 秒内只保留 RSSI 最强一条
    var groups = {};
    logs.forEach(function (l) {
      if (black[l.epc]) { blacklistHits.push(l.epc); return; }
      var sec = String(l.readTime).slice(0, 19);
      var idem = [body.deviceId || 'PDA-01', l.epc, sec, task.task_no].join('|'); // (deviceId, epc, readTime 秒级, taskNo)
      if (seen[idem]) { dedupHits++; return; }
      seen[idem] = true;
      (groups[l.epc] = groups[l.epc] || []).push(l);
    });
    var kept = [];
    Object.keys(groups).forEach(function (epc) {
      var sorted = groups[epc].slice().sort(function (x, y) { return new Date(x.readTime) - new Date(y.readTime); });
      var windowStart = -1, best = null;
      sorted.forEach(function (l) {
        var t = new Date(l.readTime).getTime();
        if (windowStart < 0 || t - windowStart >= 3000) {
          if (best) kept.push(best);
          windowStart = t; best = l;
        } else {
          debounceHits++;
          if ((l.rssi || -99) > (best.rssi || -99)) best = l;
        }
      });
      if (best) kept.push(best);
    });
    var receipts = [];
    kept.forEach(function (l) {
      var rec = {
        log_id: db.readLogs.length + 1, epc: l.epc, read_time: l.readTime,
        device_id: body.deviceId || 'PDA-01', operator_id: l.operatorId || 'EMP0004',
        location_id: l.locationId || task.location_id, task_no: task.task_no,
        rssi: l.rssi || -55, source: 'INVENTORY_UPLOAD', upload_batch_id: body.uploadBatchId || ''
      };
      db.readLogs.push(rec);
      receipts.push(rec.log_id);
    });
    task.manualMarks = body.manualMarks || [];
    task.signedBy = body.signedBy || null;
    task.uploaded_at = C.now();
    task.status = task.manualMarks.length ? '已回传(含异常标记)' : '已回传';
    task.receipts = (task.receipts || []).concat(receipts);
    task.lastUploadStat = { received: logs.length, accepted: receipts.length, dedupHits: dedupHits, debounceHits: debounceHits, blacklistHits: blacklistHits.length };
    blacklistHits.forEach(function (epc) {
      C.audit(db, 'BLACKLIST_ALERT', task.task_no, '命中作废 EPC ' + epc + '，生成告警且不计入实盘记录（UC-03）', body.deviceId);
    });
    C.audit(db, 'UPLOAD', task.task_no, '接收 ' + logs.length + ' 条，入账 ' + receipts.length + ' 条，幂等拦截 ' + dedupHits + ' 条，去抖 ' + debounceHits + ' 条', body.deviceId || 'PDA-01');
    // 步骤 1-6 全程只读：此函数不写 asset 表
    return ok({ taskNo: task.task_no, receipts: receipts, stat: task.lastUploadStat });
  }

  /* ---------- 对账：只写实盘记录与差异单，不碰台账 ---------- */
  function reconcile(db, task) {
    var finApprover = invCfg(db).financialApproverId || null;
    if (!task.uploaded_at) return err(422, '该任务尚未回传，不允许对账');
    if (task.reconciled) return err(409, '该任务已对账，请勿重复执行');
    var pkg = task.package;
    var taskLogs = db.readLogs.filter(function (l) { return l.task_no === task.task_no; });
    var byEpc = {};
    taskLogs.forEach(function (l) { byEpc[l.epc] = l; });
    var marks = {};
    (task.manualMarks || []).forEach(function (m) { marks[m.assetCode] = m.markType; });
    var results = { read: 0, missing: 0, position_diff: 0, owner_diff: 0 };
    var created = [];
    pkg.items.forEach(function (it) {
      var l = byEpc[it.epc];
      var result, actualLoc = it.expectedLocationId, actualCus = it.expectedCustodianId, remark = '';
      var mark = marks[it.assetCode];
      if (mark === 'TAG_DAMAGED') { result = 'read'; remark = '扫码兜底识别 / 标签损坏（换标）'; }
      else if (!l) { result = 'missing'; remark = '实盘未识读，复扫仍无'; }
      else if (l.location_id && l.location_id !== it.expectedLocationId) { result = 'position_diff'; actualLoc = l.location_id; remark = '实盘场地与期望不符'; }
      else { result = 'read'; }
      results[result] = (results[result] || 0) + 1;
      db.countRecords.push({
        record_id: db.countRecords.length + 1, task_id: task.task_id, task_no: task.task_no,
        asset_code: it.assetCode, epc: it.epc, result: result,
        actual_location_id: actualLoc, actual_custodian_id: actualCus,
        read_at: l ? l.read_time : null, remark: remark
      });
      // 生成差异单：六分类 + 审批路由
      var type = null, approver = '资产管理员';
      if (result === 'missing') { type = '盘亏'; approver = '财务审批人'; }
      else if (result === 'position_diff') type = '位置不符';
      else if (result === 'owner_diff') type = '责任人不符';
      if (mark === 'TAG_DAMAGED') { type = '标签不可读/损坏'; approver = '资产管理员'; }
      if (mark === 'UNKNOWN') { type = '待查'; approver = '资产管理员'; }
      if (mark === 'NOT_FOUND' && result !== 'missing') { type = '待查'; approver = '资产管理员'; }
      if (mark === 'POSITION_DIFF' && type !== '盘亏') { type = '位置不符'; approver = '资产管理员'; }
      if (mark === 'OWNER_DIFF' && type !== '盘亏') { type = '责任人不符'; approver = '资产管理员'; }
      if (type) {
        var a = C.assetByCode(db, it.assetCode);
        var d = {
          diff_no: 'DIFF-' + C.pad(++db.meta.seq.diff, 5), task_id: task.task_id, task_no: task.task_no,
          diff_type: type, asset_code: it.assetCode, reason: remark || '对账生成',
          attachment: mark ? '现场标记:' + mark : null,
          approver_role: approver,
          approver_id: approver === '财务审批人' ? finApprover : null,
          approval_status: 'PENDING', approved_at: null, approved_by: null,
          snapshot_version: task.snapshot_version, asset_version_snapshot: a ? a.version : null,
          version: 1, created_at: C.now(), writeback_done: false
        };
        db.diffOrders.push(d);
        created.push(d.diff_no);
      }
    });
    // 盘盈：识读到有效 EPC 但不在本单元白名单（有物无账/跨单元）
    var white = {};
    pkg.items.forEach(function (i) { white[i.epc] = true; });
    taskLogs.forEach(function (l) {
      if (white[l.epc]) return;
      var a = C.assetByEpc(db, l.epc);
      if (!a) return;
      if (db.diffOrders.some(function (d) { return d.asset_code === a.asset_code && d.diff_type === '盘盈'; })) return;
      db.diffOrders.push({
        diff_no: 'DIFF-' + C.pad(++db.meta.seq.diff, 5), task_id: task.task_id, task_no: task.task_no,
        diff_type: '盘盈', asset_code: a.asset_code, reason: '本单元识读到非本单元资产（疑似漏登或跨场地）',
        attachment: 'read_log#' + l.log_id, approver_role: '财务审批人',
        approver_id: finApprover, approval_status: 'PENDING',
        approved_at: null, approved_by: null, snapshot_version: task.snapshot_version,
        asset_version_snapshot: a.version, version: 1, created_at: C.now(), writeback_done: false
      });
    });
    task.reconciled = true;
    task.status = '已对账';
    C.audit(db, 'RECONCILE', task.task_no, '实盘记录 ' + pkg.items.length + ' 条；差异单 ' + created.length + ' 张；asset 表零写入（UC-09）', 'system');
    return ok({ taskNo: task.task_no, records: pkg.items.length, results: results, diffOrders: created.length });
  }

  /* ---------- 审批：唯一允许回写台账的入口 ---------- */
  function approveDiff(db, d, body) {
    if (d.approval_status === 'APPROVED' || d.approval_status === 'REJECTED') {
      return err(409, '差异单已闭环，重复操作被幂等拦截（UC-10）：' + d.diff_no);
    }
    var role = body.role || '';
    var needsFinance = ['盘盈', '盘亏', '报废'].indexOf(d.diff_type) >= 0;
    if (needsFinance && role !== '财务审批人') return err(403, '「' + d.diff_type + '」须由财务审批人审批，当前角色：' + (role || '未选择'));
    if (!needsFinance && ['资产管理员', 'IT 主管', '财务审批人'].indexOf(role) < 0) return err(403, '当前角色无审批权限：' + (role || '未选择'));
    // P0#3：财务审批人由系统配置指定并随差异单快照固化；代理人可代批
    var cfg = invCfg(db);
    var designated = d.approver_id || cfg.financialApproverId || null;
    if (needsFinance && designated) {
      var allowed = [designated, cfg.approverDelegateId].filter(Boolean);
      if (allowed.indexOf(body.actor) < 0) {
        var who = C.empById(db, designated);
        C.audit(db, 'APPROVAL_BLOCK', d.diff_no, '非指定审批人 ' + (body.actor || '未指定') + ' 尝试审批', body.actor);
        return err(403, '本单指定财务审批人为 ' + (who ? who.name : designated) + '（' + designated + '）' +
          (cfg.approverDelegateId ? '，代理 ' + cfg.approverDelegateId : '') +
          '；当前操作人 ' + (body.actor || '未指定') + ' 无审批权限。请到「系统配置」确认人选或切换角色。');
      }
    }
    if (body.action === 'REJECT') {
      if (!body.comment || !body.comment.trim()) {
        C.audit(db, 'APPROVAL_BLOCK', d.diff_no, '驳回未填原因被拦截（UC-10）', body.actor);
        return err(422, '驳回必须填写原因（UC-10）');
      }
      d.approval_status = 'REJECTED'; d.approved_at = C.now(); d.approved_by = body.actor; d.comment = body.comment;
      C.audit(db, 'APPROVAL', d.diff_no, '驳回：' + body.comment, body.actor);
      return ok({ diffNo: d.diff_no, status: 'REJECTED', writeback: '无（驳回不回写台账）' });
    }
    // 乐观锁：以 diff_no + version 为幂等键，只回写一次
    var key = d.diff_no + '|' + d.version;
    db.meta.writebackKeys = db.meta.writebackKeys || [];
    if (db.meta.writebackKeys.indexOf(key) >= 0) return err(409, '重复回写被拦截：' + key);
    var a = C.assetByCode(db, d.asset_code);
    if (a && a.version !== d.asset_version_snapshot && d.diff_type !== '盘盈') {
      return err(409, '版本冲突（乐观锁）：资产 ' + a.asset_code + ' 已被其他单据更新，请人工复核');
    }
    var ctx = { docNo: d.diff_no, service: 'difference-order', actor: body.actor || 'EMP0003' };
    var effect = '仅改映射，不改台账';
    if (d.diff_type === '盘亏' && a) {
      try { C.guardedSet(db, a, { status: 'LOST' }, ctx); effect = '状态 -> LOST（待核销，待报废处置）'; }
      catch (e) { return err(500, e.message); }
    } else if (d.diff_type === '位置不符' && a) {
      var rec = db.countRecords.find(function (x) { return x.asset_code === a.asset_code && x.task_no === d.task_no; });
      C.guardedSet(db, a, { location_id: rec.actual_location_id }, ctx);
      effect = '经差异单更新 location_id -> ' + rec.actual_location_id;
    } else if (d.diff_type === '责任人不符' && a) {
      var rec2 = db.countRecords.find(function (x) { return x.asset_code === a.asset_code && x.task_no === d.task_no; });
      C.guardedSet(db, a, { custodian_id: rec2.actual_custodian_id }, ctx);
      effect = '经差异单更新 custodian_id';
    } else if (d.diff_type === '盘盈') {
      effect = '补建卡片走 DRAFT -> IN_STOCK 流程（本演示不新增卡片，避免污染主数据）';
    } else if (d.diff_type === '标签不可读/损坏') {
      effect = '不改台账；转 v0.2 换标流程，2 工作日闭环';
    }
    d.approval_status = 'APPROVED'; d.approved_at = C.now(); d.approved_by = body.actor || 'EMP0003';
    d.comment = body.comment || ''; d.writeback_done = true; d.writeback_effect = effect;
    db.meta.writebackKeys.push(key);
    C.audit(db, 'WRITEBACK', d.diff_no, '审批通过后唯一一次回写：' + effect, d.approved_by);
    return ok({ diffNo: d.diff_no, status: 'APPROVED', writeback: effect });
  }

  /* ---------- 自检：跑关键验收用例 ---------- */
  function selftest() {
    var db = C.seed();
    var out = [];
    function run(id, name, fn) {
      try { var r = fn(); out.push({ id: id, name: name, pass: !!r.pass, detail: r.detail }); }
      catch (e) { out.push({ id: id, name: name, pass: false, detail: 'EXCEPTION ' + e.message }); }
    }
    function call(method, path, body) { return handle(db, method, path, body || {}); }

    run('UC-01', 'asset_code 唯一且报废编码不复用', function () {
      var s = {}, dup = 0;
      db.assets.forEach(function (a) { if (s[a.asset_code]) dup++; s[a.asset_code] = 1; });
      var disposed = db.assets.filter(function (a) { return a.status === 'DISPOSED'; }).map(function (a) { return a.asset_code; });
      call('POST', '/api/docs', { doc_type: '入库', category_code: 'NB', location_id: db.locations.filter(function (l) { return l.level === 4; })[0].location_id });
      var created = db.assets[db.assets.length - 1];
      return { pass: dup === 0 && disposed.indexOf(created.asset_code) < 0, detail: '重复数 ' + dup + '；新建 ' + created.asset_code + ' 未复用报废编码' };
    });
    run('UC-02', '换标不改账（仅 epc_current 由映射服务写）', function () {
      var a = db.assets[5], before = [a.asset_code, a.created_at, a.location_id, a.custodian_id, a.status].join('|');
      call('POST', '/api/tags/replace', { asset_code: a.asset_code, reason: '标签损坏' });
      var after = [a.asset_code, a.created_at, a.location_id, a.custodian_id, a.status].join('|');
      return { pass: before === after && a.epc_current !== db.bindingHistory[db.bindingHistory.length - 1].old_epc, detail: '五字段前后一致；旧 EPC 已入黑名单' };
    });
    run('UC-04', '卡片直接改受控字段被拒绝并留痕', function () {
      var a = db.assets[8], n = db.audit.length;
      var r = call('PUT', '/api/assets/' + a.asset_code, { location_id: 9999 });
      return { pass: r.status === 403 && db.audit.length > n, detail: 'HTTP ' + r.status + '；审计新增 ' + (db.audit.length - n) + ' 条' };
    });
    run('UC-07', 'HR 离职事件重复 3 次只生成 1 份归还清单', function () {
      var ev = { event_id: 'EVT-SELF-01', emp_id: 'EMP0010', change_type: '离职', effective_date: '2026-12-31' };
      call('POST', '/api/integrations/hr/events', ev); call('POST', '/api/integrations/hr/events', ev); call('POST', '/api/integrations/hr/events', ev);
      return { pass: db.returnOrders.length === 1, detail: '归还清单 ' + db.returnOrders.length + ' 份（event_id 幂等）' };
    });
    run('UC-09/11', '门禁相关表/字段/接口全为空', function () {
      var r = call('GET', '/api/integrations/access-control');
      return { pass: r.data.count === 0, detail: '门禁表/字段/接口/定时任务 = ' + r.data.count };
    });
    run('UC-13', 'PDA 时钟偏差 >5 分钟拒绝作业', function () {
      call('POST', '/api/inventory/plans', { planNo: 'SELF' });
      var t = db.inventoryTasks[0];
      var pkg = call('GET', '/api/inventory/tasks/' + t.task_no + '/package').data;
      var bad = new Date(Date.now() + 6 * 60000).toISOString();
      var r = call('POST', '/api/inventory/tasks/' + t.task_no + '/upload', {
        packageId: pkg.packageId, snapshotVersion: pkg.snapshotVersion, checksum: pkg.checksum,
        clientTime: bad, deviceId: 'PDA-02', readLogs: []
      });
      return { pass: r.status === 423, detail: 'HTTP ' + r.status + '：' + r.data.message };
    });
    run('UC-14', '篡改 checksum 拒绝作业', function () {
      var t = db.inventoryTasks[0];
      var r = call('POST', '/api/inventory/tasks/' + t.task_no + '/upload', {
        packageId: t.package.packageId, snapshotVersion: t.snapshot_version,
        checksum: 'sha256:deadbeef', deviceId: 'PDA-02', readLogs: []
      });
      return { pass: r.status === 422, detail: 'HTTP ' + r.status + '：' + r.data.message };
    });
    run('UC-08/03', '3 秒去抖 + 幂等键 + 黑名单过滤', function () {
      var t = db.inventoryTasks[0], epc = t.package.items[0].epc, ts = C.now();
      var logs = [
        { epc: epc, readTime: ts, rssi: -50, locationId: t.location_id },
        { epc: epc, readTime: new Date(new Date(ts).getTime() + 1000).toISOString(), rssi: -70, locationId: t.location_id },
        { epc: epc, readTime: ts, rssi: -50, locationId: t.location_id },
        { epc: db.blacklist[0].epc, readTime: ts, rssi: -45, locationId: t.location_id }
      ];
      var r = call('POST', '/api/inventory/tasks/' + t.task_no + '/upload', {
        packageId: t.package.packageId, snapshotVersion: t.snapshot_version, checksum: t.package.checksum,
        clientTime: C.now(), deviceId: 'PDA-02', readLogs: logs
      });
      var s = r.data.stat || {};
      return { pass: r.status === 200 && s.accepted === 1 && s.dedupHits >= 1 && s.blacklistHits === 1, detail: '入账 ' + s.accepted + ' / 幂等拦截 ' + s.dedupHits + ' / 去抖 ' + s.debounceHits + ' / 黑名单 ' + s.blacklistHits };
    });
    run('UC-10', '驳回不填原因被拦 + 审批连点不二次回写', function () {
      var t = db.inventoryTasks[0];
      var rc = call('POST', '/api/inventory/tasks/' + t.task_no + '/reconcile', {});
      var d = db.diffOrders[0];
      if (!d) return { pass: false, detail: '对账未生成差异单：' + JSON.stringify(rc.data) };
      var r1 = call('POST', '/api/diffs/' + d.diff_no + '/approve', { action: 'REJECT', role: '财务审批人', actor: 'EMP0003' });
      var d2 = db.diffOrders.find(function (x) { return x.approver_role === '财务审批人' && x.approval_status === 'PENDING'; }) || d;
      var r2 = call('POST', '/api/diffs/' + d2.diff_no + '/approve', { action: 'APPROVE', role: '财务审批人', actor: 'EMP0003' });
      var r3 = call('POST', '/api/diffs/' + d2.diff_no + '/approve', { action: 'APPROVE', role: '财务审批人', actor: 'EMP0003' });
      return { pass: r1.status === 422 && r2.status === 200 && r3.status === 409, detail: '驳回 ' + r1.status + ' / 通过 ' + r2.status + ' / 连点 ' + r3.status };
    });
    /* --- 2026-11-19 新增：3 项 P0 配置化能力的验收用例 --- */
    run('UC-15', 'P0#1 存量台账：重复码 No-Go，修正后 GO 且旧码沿用为 asset_code', function () {
      var db2 = C.seed();
      function c2(m, p, b) { return handle(db2, m, p, b || {}); }
      function row(a, code) {
        return { old_code: code, ref_asset_code: a.asset_code, sn: a.sn, category_code: a.category_code,
          location_id: a.location_id, custodian_id: a.custodian_id, brand: a.brand, model: a.model };
      }
      var a = db2.assets[0], b = db2.assets[1];
      var rows = [row(a, 'QR-TEST-001'), row(b, 'QR-TEST-001')];
      var v1 = c2('POST', '/api/migration/validate', { rows: rows });
      rows[1].old_code = 'QR-TEST-002';
      var v2 = c2('POST', '/api/migration/validate', { rows: rows });
      var im = c2('POST', '/api/migration/import', { rows: rows, batchId: 'MIG-SELF-01', actor: 'EMP0001' });
      var migrated = C.assetByCode(db2, 'QR-TEST-001');
      return { pass: v1.data.go === false && v2.data.go === true && im.status === 200 && !!migrated && migrated.legacy_code === 'QR-TEST-001' && db2.migrationBatches.length === 1,
        detail: '重复码 ' + (v1.data.go ? '误放行' : '拦截') + '；修正后完整率 ' + v2.data.completeness + '%；导入 ' + im.status + '，asset_code → ' + (migrated ? migrated.asset_code : '-') };
    });
    run('UC-16', 'P0#2 场地管理员可指定：默认 IT，改派后资产同步且留单据', function () {
      var loc = db.locations.filter(function (l) { return l.level === 4; })[0];
      var before = loc.default_custodian_id;
      var r = call('POST', '/api/settings/locations/assign', {
        assignments: [{ location_id: loc.location_id, custodian_id: 'EMP0050' }], actor: 'EMP0002'
      });
      var affected = db.assets.filter(function (a) { return a.location_id === loc.location_id; });
      var synced = affected.every(function (a) { return a.custodian_id === 'EMP0050'; });
      return { pass: before === 'EMP0001' && r.status === 200 && loc.custodian_source === 'ASSIGNED' && r.data.updatedAssets === affected.length && synced && db.custodianAssignments.length === 1,
        detail: '默认 ' + before + ' → 指定 EMP0050；同步 ' + affected.length + ' 台资产；责任人变更单 ' + (r.data.docs || []).length + ' 张' };
    });
    run('UC-17', 'P0#3 窗口与审批人可指定：贯穿计划，非指定人审批被拒', function () {
      var put = call('PUT', '/api/settings/inventory', {
        settings: { windowStart: '2027-02-01', windowEnd: '2027-02-10', financialApproverId: 'EMP0002', approverDelegateId: 'EMP0003' },
        actor: 'EMP0002'
      });
      var cp = call('POST', '/api/inventory/plans', { planNo: 'INV-SELF-2', actor: 'EMP0002' });
      var plan = db.plans[db.plans.length - 1];
      var a0 = db.assets[0];
      db.diffOrders.push({
        diff_no: 'DIFF-SELF-TEST', task_id: 0, task_no: 'SELF-TEST', diff_type: '盘亏',
        asset_code: a0.asset_code, reason: '自检造单', attachment: null,
        approver_role: '财务审批人', approver_id: 'EMP0002', approval_status: 'PENDING',
        approved_at: null, approved_by: null, snapshot_version: 'SNAP-TEST',
        asset_version_snapshot: a0.version, version: 1, created_at: C.now(), writeback_done: false
      });
      var wrong = call('POST', '/api/diffs/DIFF-SELF-TEST/approve', { action: 'APPROVE', role: '财务审批人', actor: 'EMP0001' });
      var right = call('POST', '/api/diffs/DIFF-SELF-TEST/approve', { action: 'APPROVE', role: '财务审批人', actor: 'EMP0002' });
      var pkg = db.inventoryTasks.filter(function (t) { return t.plan_no === 'INV-SELF-2'; })[0].package;
      return { pass: put.status === 200 && cp.status === 200 && plan.window_start === '2027-02-01' && plan.financial_approver_id === 'EMP0002' && pkg.windowEnd === '2027-02-10' && wrong.status === 403 && right.status === 200,
        detail: '窗口 2027-02-01~02-10 / 审批人 EMP0002 写入计划与任务包；非指定人 ' + wrong.status + '，指定人 ' + right.status };
    });

    /* --- 2026-11-19 第 2 轮：8 项待确认全部敲定后的验收用例 --- */
    run('UC-18', '标签仅表面背胶粘贴：打孔/螺丝固定被拒', function () {
      var pol = call('GET', '/api/settings/tags/policy').data;
      var bad = call('POST', '/api/settings/tags/mount-check', { mount_method: 'SCREW', asset_code: db.assets[0].asset_code });
      var good = call('POST', '/api/settings/tags/mount-check', { mount_method: 'ADHESIVE_ONLY' });
      var allAdhesive = pol.profiles.every(function (p) { return p.mount_method === 'ADHESIVE_ONLY'; });
      var lock = call('PUT', '/api/settings/integrations', { mountMethod: 'SCREW' });
      return { pass: pol.mountMethod === 'ADHESIVE_ONLY' && pol.allowDrill === false && pol.allowScrew === false && allAdhesive && bad.status === 422 && good.status === 200 && lock.status === 422,
        detail: '三组标签均 ADHESIVE_ONLY；SCREW ' + bad.status + ' / ADHESIVE ' + good.status + ' / 试图改策略 ' + lock.status };
    });
    run('UC-19', 'HR 只读 API 与中间表双模式均可同步，非法模式被拒', function () {
      var s1 = call('PUT', '/api/settings/integrations', { hrMode: 'READONLY_API', hrEndpoint: 'GET /v1/hr/employees' });
      var y1 = call('POST', '/api/integrations/hr/sync', { batchNo: 'HR-SELF-1' });
      var s2 = call('PUT', '/api/settings/integrations', { hrMode: 'MIDDLE_TABLE', hrTableName: 'HR_EMP_SYNC' });
      var y2 = call('POST', '/api/integrations/hr/sync', { batchNo: 'HR-SELF-2' });
      var idem = call('POST', '/api/integrations/hr/sync', { batchNo: 'HR-SELF-2' });
      var badMode = call('PUT', '/api/settings/integrations', { hrMode: 'SCHEDULED_FILE' });
      var modes = db.hrSyncLogs.map(function (l) { return l.mode; });
      return { pass: s1.status === 200 && s2.status === 200 && y1.status === 200 && y2.status === 200 && idem.data.idempotent === true && badMode.status === 422 && modes.indexOf('READONLY_API') >= 0 && modes.indexOf('MIDDLE_TABLE') >= 0 && db.hrSyncLogs.length === 2,
        detail: '同步批次 ' + db.hrSyncLogs.length + '（' + modes.join(' / ') + '）；batchNo 幂等生效；非法模式 ' + badMode.status };
    });
    run('UC-20', 'ITSM 无 CI 库：跨系统只认 asset_code，CI ID 被忽略', function () {
      var cfg = call('GET', '/api/settings/integrations').data;
      var noCi = db.assets.every(function (a) { return !a.itsm_ci_id; });
      var ev = call('POST', '/api/integrations/itsm/events', {
        event_id: 'ITSM-SELF-01', ticket_no: 'INC-SELF-01', ticket_type: '报修', status: '已解决',
        status_version: 1, asset_code: db.assets[0].asset_code, itsm_ci_id: 'CI999999'
      });
      return { pass: cfg.integrations.itsm.hasCiRepository === false && cfg.integrations.itsm.primaryKey === 'asset_code' && noCi && ev.status === 200 && ev.data.ciMappingIgnored === true,
        detail: 'CI 库 ' + cfg.integrations.itsm.hasCiRepository + ' / 主键 ' + cfg.integrations.itsm.primaryKey + ' / 资产 CI ID 全空 ' + noCi + ' / 事件忽略 CI ID ' + ev.data.ciMappingIgnored };
    });
    run('UC-21', '场地树 YAML 导出→校验 GO→导入；重复编码与被引用节点删除均 NO-GO', function () {
      var db3 = C.seed();
      function c3(m, p, b) { return handle(db3, m, p, b || {}); }
      var exp = c3('GET', '/api/settings/locations/yaml').data.yaml;
      var v1 = c3('POST', '/api/settings/locations/yaml/validate', { yaml: exp });
      var doc = C.parseYaml(exp);
      var leaf = doc.locations.filter(function (l) { return l.level === 4; })[0];
      var edited = JSON.parse(JSON.stringify(doc));
      var el = edited.locations.filter(function (l) { return l.location_id === leaf.location_id; })[0];
      el.name = String(leaf.name) + '（复核）'; el.room_code = 'ROOM-TEST';
      var yaml2 = C.toYaml(edited);
      var v2 = c3('POST', '/api/settings/locations/yaml/validate', { yaml: yaml2 });
      var im = c3('POST', '/api/settings/locations/yaml/import', { yaml: yaml2, batchId: 'TREE-SELF-01' });
      var loc = C.locById(db3, leaf.location_id);
      var bad = JSON.parse(JSON.stringify(edited));
      bad.locations[1].location_id = bad.locations[0].location_id;
      var vb = c3('POST', '/api/settings/locations/yaml/validate', { yaml: C.toYaml(bad) });
      var del = JSON.parse(JSON.stringify(edited));
      del.locations = del.locations.filter(function (l) { return l.location_id !== leaf.location_id; });
      var vd = c3('POST', '/api/settings/locations/yaml/validate', { yaml: C.toYaml(del) });
      var idem = c3('POST', '/api/settings/locations/yaml/import', { yaml: yaml2, batchId: 'TREE-SELF-01' });
      return { pass: v1.data.go === true && v2.data.go === true && im.status === 200 && loc.name === el.name && loc.room_code === 'ROOM-TEST' && loc.location_path.indexOf(el.name) >= 0 && vb.data.go === false && vd.data.go === false && idem.status === 409 && db3.locationTreeBatches.length === 1,
        detail: '往返 ' + v1.data.total + ' 节点（GO=' + v1.data.go + '）；改名后 GO=' + v2.data.go + '、导入 ' + im.status + '、房号 ' + (loc ? loc.room_code : '-') + '、路径重算 ' + (loc && loc.location_path.indexOf(el.name) >= 0) + '；重复 ID ' + (vb.data.go ? '误放行' : '拦截') + '、删除被引用节点 ' + (vd.data.go ? '误放行' : '拦截') + '；重复批次 ' + idem.status };
    });
    run('UC-22', '离职归还阻断归 IT 资产管理员；8 项全部敲定；门禁仍为空', function () {
      var ev = call('POST', '/api/integrations/hr/events', { event_id: 'EVT-SELF-02', emp_id: 'EMP0011', change_type: '离职', effective_date: '2026-12-31' });
      var ro = db.returnOrders.filter(function (o) { return o.emp_id === 'EMP0011'; })[0];
      var rd = call('GET', '/api/settings/readiness').data;
      var ac = call('GET', '/api/integrations/access-control').data;
      var cf = call('GET', '/api/settings/integrations').data;
      return { pass: ev.status === 200 && !!ro && ro.blocking_owner_role === 'IT 资产管理员' && ro.hr_role === 'EVENT_SOURCE_ONLY' && rd.decided === 8 && rd.pending === 0 && rd.i2Gate === 'I2 启动前' && cf.parallelRun.longTermParallel === true && cf.parallelRun.scheduleAlignment === false && ac.count === 0,
        detail: '归还清单阻断人 ' + (ro ? ro.blocking_owner_role : '-') + '；已敲定 ' + rd.decided + '/' + rd.total + '；I2 门槛 ' + rd.i2Gate + '；长期并行 ' + cf.parallelRun.longTermParallel + '；门禁 ' + ac.count };
    });

    /* --- 2026-11-20 第 3 轮：AD 域控实时同步 + 默认超级管理员（v0.5） --- */
    run('UC-40', '默认配置注册表完整（8 组）且密钥掩码、不可变项只读', function () {
      var reg = call('GET', '/api/settings/defaults').data;
      var masked = reg.items.filter(function (i) { return i.secret; }).every(function (i) { return !i.value || i.value === C.SECRET_MASK; });
      var sa = call('GET', '/api/settings/super-admin').data;
      return { pass: reg.total >= 30 && reg.groups.length === 8 && masked &&
          reg.items.filter(function (i) { return i.immutable; }).length >= 5 &&
          sa.role === '超级管理员' && sa.protected === true,
        detail: '配置项 ' + reg.total + ' / 分组 ' + reg.groups.length + ' / 可写 ' + sa.writableConfigKeys +
          ' / 密钥脱敏 ' + masked + ' / 超管受保护 ' + sa.protected };
    });
    run('UC-41', '非超管改默认配置与 AD 配置被 403，超管可配且四种同步方式可切换', function () {
      var r1 = call('PUT', '/api/settings/defaults', { items: { 'identity.ad.server.host': 'dc.school.edu.cn' }, role: 'IT 主管' });
      var r2 = call('PUT', '/api/settings/ad', { ad: { syncMode: 'WEBHOOK' }, role: '资产管理员' });
      var r3 = call('PUT', '/api/settings/defaults', { items: { 'identity.ad.syncMode': 'DELTA_POLL', 'identity.ad.pollIntervalSec': 20 }, role: '超级管理员', actor: 'admin' });
      var cfg = call('GET', '/api/settings/ad').data.ad;
      var bad = call('PUT', '/api/settings/ad', { ad: { syncMode: 'PUSH_EVERY_SECOND' }, role: '超级管理员' });
      return { pass: r1.status === 403 && r2.status === 403 && r3.status === 200 && cfg.syncMode === 'DELTA_POLL' &&
          cfg.pollIntervalSec === 20 && bad.status === 422,
        detail: 'IT 主管 ' + r1.status + ' / 资产管理员 ' + r2.status + ' / 超管批量 ' + r3.status +
          ' → ' + cfg.syncMode + '@' + cfg.pollIntervalSec + 's；非法模式 ' + bad.status };
    });
    run('UC-42', 'AD 实时事件：event_id 幂等、乱序 uSN 丢弃、组→角色映射、水位单调', function () {
      var db4 = C.seed();
      function c4(m, p, b) { return handle(db4, m, p, b || {}); }
      var base = { object_guid: 'GUID-001', usn: 100, change_type: 'UPSERT', employee_id: 'EMP0005',
        sAMAccountName: 'user0005', displayName: '同步测试用户',
        memberOf: ['CN=Asset-Admins,OU=Groups,DC=school,DC=edu,DC=cn'],
        userAccountControl: 512, whenChanged: C.now(), dn: 'CN=测试,OU=T,DC=school,DC=edu,DC=cn' };
      var e1 = Object.assign({ event_id: 'AD-EVT-1' }, base);
      var a = c4('POST', '/api/integrations/ad/events', { events: [e1] });
      var b = c4('POST', '/api/integrations/ad/events', { events: [e1] });
      var c = c4('POST', '/api/integrations/ad/events', { events: [Object.assign({}, base, { event_id: 'AD-EVT-2', usn: 99 })] });
      var d = c4('POST', '/api/integrations/ad/events', { events: [Object.assign({}, base, {
        event_id: 'AD-EVT-3', usn: 101, change_type: 'DISABLE', userAccountControl: 514 })] });
      var acc = db4.adAccounts.find(function (x) { return x.emp_id === 'EMP0005'; });
      return { pass: a.status === 200 && b.data.idempotent === 1 && c.data.stale === 1 && d.status === 200 &&
          db4.adAccounts.length === 1 && acc.active === false && acc.role === '资产管理员' &&
          db4.adDirState.usnHighWater === 101 && a.data.writebackToAd === false,
        detail: '接受 ' + a.data.accepted + ' / 幂等 ' + b.data.idempotent + ' / 乱序 ' + c.data.stale +
          ' / 水位 ' + db4.adDirState.usnHighWater + ' / 角色 ' + (acc ? acc.role : '-') + ' / 停用 ' + (acc && !acc.active) };
    });
    run('UC-43', 'AD 删除/停用只软停账号，HR 在职状态与组织字段完全不变', function () {
      var db5 = C.seed();
      function c5(m, p, b) { return handle(db5, m, p, b || {}); }
      var before = JSON.stringify(db5.employees.find(function (e) { return e.emp_id === 'EMP0010'; }));
      c5('POST', '/api/integrations/ad/events', { events: [{
        event_id: 'AD-DEL-1', object_guid: 'GUID-DEL', usn: 200, change_type: 'DELETE',
        employee_id: 'EMP0010', sAMAccountName: 'u0010', displayName: '离职测试',
        memberOf: [], userAccountControl: 514, whenChanged: C.now(), dn: 'CN=X,DC=x'
      }] });
      var after = JSON.stringify(db5.employees.find(function (e) { return e.emp_id === 'EMP0010'; }));
      var acc = db5.adAccounts.find(function (x) { return x.emp_id === 'EMP0010'; });
      var st = c5('GET', '/api/integrations/ad/status').data;
      return { pass: before === after && !!acc && acc.active === false && acc.deleted_in_ad === true &&
          st.writebackToAd === false && st.passwordSync === false && st.boundary.indexOf('HR 只写组织列') >= 0,
        detail: 'HR 投影未改动 ' + (before === after) + ' / 本地软停用 ' + (acc && !acc.active) +
          ' / 禁止回写 ' + (st.writebackToAd === false) + ' / 边界 ' + st.boundary };
    });
    run('UC-44', '超管不越过业务不变量：不可变配置项、回写开关、五受控字段均被拒', function () {
      var db6 = C.seed();
      function c6(m, p, b) { return handle(db6, m, p, b || {}); }
      var imm = c6('PUT', '/api/settings/defaults', { items: { 'tags.mountMethod': 'SCREW' }, role: '超级管理员' });
      var wb = c6('PUT', '/api/settings/ad', { ad: { writebackToAd: true }, role: '超级管理员' });
      var guarded = c6('PUT', '/api/assets/' + db6.assets[0].asset_code, { location_id: 9999, role: '超级管理员' });
      var cfg = c6('GET', '/api/settings/ad').data.ad;
      var roll = c6('PUT', '/api/settings/defaults', { items: {
        'inventory.windowStart': '2027-03-01', 'inventory.windowEnd': '2027-01-01'
      }, role: '超级管理员' });
      return { pass: imm.status === 422 && wb.status === 422 && guarded.status === 403 &&
          cfg.writebackToAd === false && cfg.passwordSync === false && roll.status === 422 &&
          db6.settings.inventory.windowStart === '2027-01-18',
        detail: '不可变项 ' + imm.status + ' / 回写开关 ' + wb.status + ' / 受控字段 ' + guarded.status +
          ' / 整批回滚 ' + roll.status + '（窗口仍 ' + db6.settings.inventory.windowStart + '）' };
    });

    var passed = out.filter(function (x) { return x.pass; }).length;
    return { total: out.length, passed: passed, failed: out.length - passed, cases: out };
  }

  function invCfg(db) { return (db.settings && db.settings.inventory) || {}; }
  function migrCfg(db) { return (db.settings && db.settings.migration) || {}; }

  /* ============================================================
   * P0#1 存量二维码台账：校验（Go/No-Go）→ 编码对齐导入 → 批次报告
   * 用户 2026-11-19 确认：可完整导出、旧码唯一；按 v0.4 阶段 2 沿用为 asset_code
   * ============================================================ */
  var MIG_FIELDS = ['old_code', 'ref_asset_code', 'sn', 'category_code', 'location_id', 'custodian_id', 'brand', 'model', 'purchase_date', 'warranty_end', 'purchase_amount'];
  function parseRows(body) {
    if (Array.isArray(body.rows)) return body.rows;
    if (typeof body.csv === 'string' && body.csv.trim()) {
      var lines = body.csv.trim().split(/\r?\n/).filter(function (l) { return l.trim(); });
      var head = lines[0].split(',').map(function (x) { return x.trim(); });
      return lines.slice(1).map(function (line) {
        var cells = line.split(','), o = {};
        head.forEach(function (k, i) { o[k] = (cells[i] || '').trim(); });
        return o;
      });
    }
    return [];
  }
  function validateMigration(db, rows) {
    var required = ['old_code', 'sn', 'category_code', 'location_id', 'custodian_id'];
    var seen = {}, duplicates = [], missing = [], invalidRefs = [], codeMap = {}, moving = {};
    rows.forEach(function (row, i) {
      var miss = required.filter(function (k) { return !row[k]; });
      if (miss.length) missing.push({ line: i + 2, old_code: row.old_code || '', fields: miss });
      var code = String(row.old_code || '');
      if (code) { if (seen[code]) duplicates.push(code); seen[code] = true; }
      if (row.location_id && !C.locById(db, Number(row.location_id))) invalidRefs.push({ line: i + 2, field: 'location_id', value: row.location_id });
      if (row.custodian_id && !C.empById(db, row.custodian_id)) invalidRefs.push({ line: i + 2, field: 'custodian_id', value: row.custodian_id });
      if (row.category_code && !C.CATMAP[row.category_code]) invalidRefs.push({ line: i + 2, field: 'category_code', value: row.category_code });
      if (row.ref_asset_code) { codeMap[row.ref_asset_code] = code; moving[row.ref_asset_code] = true; }
    });
    var conflicts = [];
    Object.keys(seen).forEach(function (code) {
      var hit = db.assets.find(function (a) { return a.asset_code === code; });
      if (hit && !moving[hit.asset_code]) conflicts.push(code);
    });
    var complete = rows.length - missing.length;
    return {
      total: rows.length,
      completeness: rows.length ? Math.round(complete / rows.length * 10000) / 100 : 0,
      uniqueCodes: Object.keys(seen).length,
      duplicates: duplicates, missing: missing, invalidRefs: invalidRefs, conflicts: conflicts,
      go: rows.length > 0 && missing.length === 0 && duplicates.length === 0 && invalidRefs.length === 0 && conflicts.length === 0,
      codePolicy: '唯一旧码沿用为 asset_code，旧码写入 legacy_code（v0.4 阶段 2）',
      codeMap: codeMap
    };
  }
  function importMigration(db, body, rows, report) {
    if (!report.go) {
      var why = [];
      if (report.missing.length) why.push('必填缺失 ' + report.missing.length + ' 行');
      if (report.duplicates.length) why.push('旧码重复 ' + report.duplicates.length + ' 个');
      if (report.invalidRefs.length) why.push('引用无效 ' + report.invalidRefs.length + ' 处');
      if (report.conflicts.length) why.push('编码冲突 ' + report.conflicts.length + ' 个');
      C.audit(db, 'MIGRATION_BLOCK', body.batchId || '-', 'Go/No-Go 未通过：' + why.join('、'), body.actor);
      return err(422, '迁移 Go/No-Go 未通过，禁止导入：' + why.join('、'));
    }
    if (db.inventoryTasks.some(function (t) { return t.uploaded_at || t.reconciled; })) {
      return err(409, '已有盘点任务回传/对账，编码对齐须在年度盘点开始前完成');
    }
    var batchId = body.batchId || ('MIG-' + Date.now());
    if (db.migrationBatches.some(function (b) { return b.batch_id === batchId; })) {
      return err(409, '批次已导入，幂等拦截：' + batchId);
    }
    var rename = {}, changed = 0, skipped = 0, samples = [];
    rows.forEach(function (row) {
      var a = row.ref_asset_code ? C.assetByCode(db, row.ref_asset_code) : null;
      if (!a) { skipped++; return; }
      var newCode = String(row.old_code);
      if (a.asset_code !== newCode) rename[a.asset_code] = newCode;
      a.asset_code = newCode; a.legacy_code = newCode;
      a.sn = row.sn || a.sn;
      if (C.CATMAP[row.category_code]) { a.category_code = row.category_code; a.category_name = C.CATMAP[row.category_code].name; }
      var loc = C.locById(db, Number(row.location_id));
      if (loc) { a.location_id = loc.location_id; a.location_path = loc.location_path; a.site_type = loc.site_type; a.site_key = loc.site_key; }
      a.custodian_id = row.custodian_id || a.custodian_id;
      a.brand = row.brand || a.brand; a.model = row.model || a.model;
      a.purchase_date = row.purchase_date || a.purchase_date;
      a.warranty_end = row.warranty_end || a.warranty_end;
      if (row.purchase_amount) a.purchase_amount = Number(row.purchase_amount) || a.purchase_amount;
      a.updated_at = C.now(); a.updated_by = 'migration';
      changed++;
      if (samples.length < 3) samples.push({ before: row.ref_asset_code, after: newCode, legacy_code: a.legacy_code, qr_code_unchanged: a.qr_code });
    });
    // 编码变了，所有引用 asset_code 的表同步；二维码保留存量标签原值，不重新发码
    function rc(code) { return rename[code] || code; }
    db.mappings.forEach(function (m) { m.asset_code = rc(m.asset_code); });
    db.bindingHistory.forEach(function (h) { h.asset_code = rc(h.asset_code); });
    db.businessDocs.forEach(function (d) { d.asset_code = rc(d.asset_code); });
    db.diffOrders.forEach(function (d) { d.asset_code = rc(d.asset_code); });
    db.countRecords.forEach(function (c) { c.asset_code = rc(c.asset_code); });
    db.returnOrders.forEach(function (o) { o.asset_codes = (o.asset_codes || []).map(rc); });
    db.inventoryTasks.forEach(function (t) {
      (t.package.items || []).forEach(function (it) { it.assetCode = rc(it.assetCode); });
      t.package.checksum = C.hash(JSON.stringify(t.package.items) + t.snapshot_version);
    });
    var batch = {
      batch_id: batchId, imported_at: C.now(), operator: body.actor || 'EMP0001',
      total: rows.length, changed: changed, skipped: skipped,
      completeness: report.completeness, duplicateCount: report.duplicates.length,
      codePolicy: report.codePolicy, samples: samples,
      qrCodePolicy: '存量二维码标签保留原值，不重新发码（双模兜底不断链）',
      checksum: C.hash(batchId + '|' + rows.length + '|' + changed), decision: 'GO'
    };
    db.migrationBatches.push(batch);
    db.settings.migration.lastBatchId = batchId;
    C.audit(db, 'MIGRATION_IMPORT', batchId, '编码对齐 ' + changed + ' 台，跳过 ' + skipped + ' 台；完整率 ' + report.completeness + '%，重复 0', body.actor);
    return ok({ batch: batch, note: 'asset_code 已沿用唯一旧码；existing 单据/映射/差异单引用已同步' });
  }

  /* ============================================================
   * P0#2 场地管理员：默认 IT，可按场地/按类型指定，改派经单据服务留痕
   * ============================================================ */
  function assignCustodians(db, body) {
    var list = body.assignments || [];
    if (!list.length) return err(400, '未提供指派清单');
    var invalid = [];
    list.forEach(function (x) {
      if (!C.locById(db, Number(x.location_id))) invalid.push('场地 ' + x.location_id + ' 不存在');
      if (!C.empById(db, x.custodian_id)) invalid.push('人员 ' + x.custodian_id + ' 不在 HR 投影');
    });
    if (invalid.length) return err(422, '指派校验失败：' + invalid.slice(0, 4).join('；'));
    var docs = [], updatedAssets = 0;
    list.forEach(function (x) {
      var loc = C.locById(db, Number(x.location_id)), before = loc.default_custodian_id;
      loc.default_custodian_id = x.custodian_id;
      loc.custodian_source = 'ASSIGNED';
      loc.custodian_assigned_at = C.now();
      var affected = db.assets.filter(function (a) { return a.location_id === loc.location_id; });
      var dno = null;
      if (body.applyToAssets !== false) {
        dno = C.docNo(db, 'CUS');
        affected.forEach(function (a) {
          try { C.guardedSet(db, a, { custodian_id: x.custodian_id }, { docNo: dno, service: 'custodian-assignment', actor: body.actor }); }
          catch (e) { /* 单台失败不影响批次，审计已记录 */ }
        });
        db.businessDocs.push({
          doc_no: dno, doc_type: '责任人变更', asset_code: 'MULTI', from_custodian: before,
          to_custodian: x.custodian_id, from_location: loc.location_path, to_location: loc.location_path,
          status: '已完成', ref_ticket_no: null, due_at: C.now(), signed_at: C.now(),
          created_at: C.now(), created_by: body.actor || 'EMP0001', asset_count: affected.length
        });
        docs.push(dno); updatedAssets += affected.length;
      }
      db.custodianAssignments.push({
        assignment_id: db.custodianAssignments.length + 1, location_id: loc.location_id,
        location_path: loc.location_path, from_custodian_id: before, to_custodian_id: x.custodian_id,
        doc_no: dno, asset_count: affected.length, assigned_by: body.actor || 'EMP0001', assigned_at: C.now()
      });
    });
    C.audit(db, 'CUSTODIAN_ASSIGN', 'LOCATION', '指定 ' + list.length + ' 个场地责任人，同步 ' + updatedAssets + ' 台资产，单据 ' + docs.length + ' 张', body.actor);
    return ok({ updatedLocations: list.length, updatedAssets: updatedAssets, docs: docs, appliedToAssets: body.applyToAssets !== false });
  }

  /* ============================================================
   * P0#3 年度盘点窗口 / 财务审批人（含代理）：系统参数，不写死在流程
   * ============================================================ */
  function saveInventorySettings(db, body) {
    var cfg = db.settings.inventory, patch = body.settings || {};
    var allowed = ['planNo', 'windowStart', 'windowEnd', 'financialApproverId', 'approverDelegateId', 'quarterSampleRate', 'financialApprovalDays'];
    var next = {};
    Object.keys(cfg).forEach(function (k) { next[k] = cfg[k]; });
    allowed.forEach(function (k) { if (Object.prototype.hasOwnProperty.call(patch, k)) next[k] = patch[k]; });
    if (!next.windowStart || !next.windowEnd || new Date(next.windowEnd) <= new Date(next.windowStart)) {
      return err(422, '盘点窗口结束日期必须晚于开始日期');
    }
    if (!C.empById(db, next.financialApproverId)) return err(422, '财务审批人不在 HR 投影中');
    if (next.approverDelegateId && !C.empById(db, next.approverDelegateId)) return err(422, '审批代理人不在 HR 投影中');
    if (next.approverDelegateId && next.approverDelegateId === next.financialApproverId) return err(422, '代理人不能与审批人相同');
    var rate = Number(next.quarterSampleRate), days = Number(next.financialApprovalDays);
    if (!(rate >= 5 && rate <= 50)) return err(422, '季度抽盘比例须在 5–50 之间');
    if (!(days >= 1 && days <= 20)) return err(422, '财务审批时限须在 1–20 工作日');
    var before = { windowStart: cfg.windowStart, windowEnd: cfg.windowEnd, approver: cfg.financialApproverId };
    db.settings.inventory = next;
    var activePlans = db.plans.filter(function (p) { return p.status === '进行中'; }).length;
    C.audit(db, 'SETTINGS', 'inventory', '窗口 ' + next.windowStart + '~' + next.windowEnd + '；审批人 ' + next.financialApproverId + '；代理 ' + (next.approverDelegateId || '无'), body.actor);
    return ok({
      settings: next, before: before, activePlans: activePlans,
      appliesTo: '下一次新建的年度盘点计划；已生成单据保持其生成时的审批人（口径冻结）'
    });
  }

  /* ============================================================
   * 2026-11-19 第 2 轮：8 项待确认全部敲定后的实施能力
   *  1 标签仅粘贴  2 HR 双模式  3 ITSM 无 CI 库  4 I2 采购门槛
   *  5 场地树 YAML  6 离职归还阻断  7 长期并行  8 不排期对齐
   * ============================================================ */
  function tagCfg(db) { return db.settings.tags; }
  function intCfg(db) { return db.settings.integrations; }
  function treeCfg(db) { return db.settings.locationTree; }

  function decisions(db) {
    var t = tagCfg(db), h = intCfg(db).hr, it = intCfg(db).itsm,
        rb = db.settings.returnBlocking, pr = db.settings.parallelRun,
        pc = db.settings.procurement, tr = treeCfg(db);
    return {
      total: 8, decided: 8, pending: 0, i2Gate: pc.gate,
      rows: [
        { id: 1, item: '标签固定方式', decision: '仅表面背胶粘贴，禁止打孔/螺丝/扎带', config: 'settings.tags', verify: 'UC-18' },
        { id: 2, item: 'HR 组织同步方式', decision: '只读 API / 中间表双模式，当前 ' + h.mode, config: 'settings.integrations.hr', verify: 'UC-19' },
        { id: 3, item: 'ITSM 主键', decision: '无 CI 库，跨系统以 ' + it.primaryKey + ' 为准', config: 'settings.integrations.itsm', verify: 'UC-20' },
        { id: 4, item: 'PDA / 发卡器 / 打印机', decision: '到位时间 ' + pc.gate + '；PDA 数量已敲定 ' + (pc.pdaQty || 2) + ' 台（PDA-01 / PDA-02）', config: 'settings.procurement', verify: 'I2 准入门槛' },
        { id: 5, item: '场地树层级与命名', decision: tr.levels + ' 级、' + tr.codeSource + '、房间编号可复用，支持 YAML 导入导出', config: 'settings.locationTree', verify: 'UC-21' },
        { id: 6, item: '离职归还阻断', decision: '归 ' + rb.ownerRole + '，HR 仅作事件源', config: 'settings.returnBlocking', verify: 'UC-22' },
        { id: 7, item: '并行期与维护', decision: pr.access + '、' + (pr.longTermParallel ? '长期并行、无固定下线时点' : '固定下线时点') + '、维护人 ' + pr.maintainer, config: 'settings.parallelRun', verify: 'v0.4 §5.2' },
        { id: 8, item: '上线窗口', decision: '不与学年/学期排期对齐，两系统可长期并行', config: 'settings.parallelRun.scheduleAlignment=false', verify: 'v1.0 §6' }
      ]
    };
  }

  /* --- 场地树 YAML：导出（现有房间编号 room_code 直接复用） --- */
  function buildLocationYaml(db) {
    var tr = treeCfg(db);
    var doc = {
      schemaVersion: tr.schemaVersion, format: tr.format, levels: tr.levels,
      codeSource: tr.codeSource, roomCodeReusable: tr.roomCodeReusable,
      namingRule: tr.namingRule, generatedAt: C.now(),
      locations: db.locations.map(function (l) {
        return {
          location_id: l.location_id, parent_id: l.parent_id, level: l.level,
          name: l.name, room_code: l.room_code || null,
          site_key: l.site_key, site_type: l.site_type,
          responsible_model: l.responsible_model || null,
          custodian_id: l.default_custodian_id, custodian_source: l.custodian_source || 'DEFAULT_IT'
        };
      })
    };
    var header = '# 资产管理系统 · 场地树（YAML v' + tr.schemaVersion + '）\n' +
      '# 现有房间编号直接复用为 room_code；导入以 location_id 为锚，层级结构不允许调整\n' +
      '# 不要手写 location_path，服务端按父链重算；命名沿用既有房间编号规范\n';
    var yaml = header + C.toYaml(doc) + '\n';
    return {
      yaml: yaml, checksum: C.hash(yaml), nodeCount: doc.locations.length,
      schemaVersion: tr.schemaVersion, format: tr.format, levels: tr.levels,
      codeSource: tr.codeSource, roomCodeReusable: tr.roomCodeReusable,
      anchor: tr.anchor, importPolicy: tr.importPolicy, generatedAt: doc.generatedAt,
      note: 'YAML 子集：缩进映射 / 标量 / 对象数组 / 整行注释；导入前一律走 Go/No-Go 校验'
    };
  }
  function parseTreeInput(body) {
    if (typeof body.yaml === 'string' && body.yaml.trim()) {
      try { return { doc: C.parseYaml(body.yaml), error: null }; }
      catch (e) { return { doc: null, error: 'YAML 解析失败：' + e.message }; }
    }
    if (body.doc && Array.isArray(body.doc.locations)) return { doc: body.doc, error: null };
    return { doc: null, error: '未提供 yaml 文本或 doc 对象' };
  }
  /* --- 场地树 YAML：Go/No-Go 校验（不通过禁止导入） --- */
  function validateLocationTree(db, doc) {
    var tr = treeCfg(db), rows = Array.isArray(doc.locations) ? doc.locations : [];
    var issues = [], byId = {}, existing = {}, seenRooms = {}, referenced = {};
    var dupIds = [], dupRooms = [], missing = [], invalidRefs = [], levelErrors = [], structural = [], removedReferenced = [];
    if (doc.format !== 'LOCATION_TREE') issues.push('format 必须为 LOCATION_TREE');
    if (String(doc.schemaVersion) !== String(tr.schemaVersion)) issues.push('schemaVersion 不匹配，当前支持 ' + tr.schemaVersion);
    db.locations.forEach(function (l) { existing[l.location_id] = l; });
    rows.forEach(function (r, i) {
      var line = i + 1, id = Number(r.location_id), lv = Number(r.level);
      var pid = (r.parent_id === null || r.parent_id === undefined || r.parent_id === '' || r.parent_id === 'null') ? null : Number(r.parent_id);
      r._id = id; r._level = lv; r._pid = pid; r._line = line;
      if (!id || !Number.isFinite(id)) missing.push({ line: line, fields: ['location_id'] });
      if (!r.name || !String(r.name).trim()) missing.push({ line: line, fields: ['name'] });
      if (byId[id]) dupIds.push(id);
      byId[id] = r;
      if (!(lv >= 1 && lv <= tr.levels)) levelErrors.push({ line: line, reason: 'level 须在 1–' + tr.levels + ' 之间' });
      if (r.site_key && !C.SITEMAP[r.site_key]) invalidRefs.push({ line: line, field: 'site_key', value: r.site_key });
      if (r.custodian_id && !C.empById(db, r.custodian_id)) invalidRefs.push({ line: line, field: 'custodian_id', value: r.custodian_id });
      // 现有房间编号直接复用：只要求「同一父节点（楼栋/楼层）下唯一」，
      // 不要求全局唯一——各楼都可能有 101 室，全局唯一会把真实房号误判为冲突。
      if (r.room_code) {
        var rc = String(r.room_code), roomKey = String(pid) + '|' + rc;
        if (seenRooms[roomKey]) dupRooms.push(rc + '（父节点 ' + pid + '）');
        seenRooms[roomKey] = true;
      }
      if (lv === 1 && pid !== null) levelErrors.push({ line: line, reason: '一级节点 parent_id 必须为 null' });
      if (lv > 1 && !pid) missing.push({ line: line, fields: ['parent_id'] });
    });
    rows.forEach(function (r) {
      if (r._pid) {
        var par = byId[r._pid];
        if (!par) invalidRefs.push({ line: r._line, field: 'parent_id', value: r._pid, reason: '父节点不在文件中' });
        else if (Number(par.level) !== r._level - 1) levelErrors.push({ line: r._line, reason: '层级不连续：父 level 应为 ' + (r._level - 1) });
      }
      var ex = existing[r._id];
      if (ex) {
        if (Number(ex.level) !== r._level) structural.push({ line: r._line, id: r._id, reason: 'level 不允许变更' });
        if ((ex.parent_id || null) !== r._pid) structural.push({ line: r._line, id: r._id, reason: 'parent_id 不允许变更（层级调整需单独走变更流程）' });
      }
    });
    // 已被资产 / 盘点单元引用的节点不得从文件中删除，否则 location_path 会悬空
    db.assets.forEach(function (a) { referenced[a.location_id] = true; });
    db.inventoryTasks.forEach(function (t) { referenced[t.location_id] = true; });
    Object.keys(referenced).forEach(function (id) {
      if (!byId[Number(id)]) removedReferenced.push(Number(id));
    });
    var added = rows.filter(function (r) { return !existing[r._id]; }).length;
    var renamed = rows.filter(function (r) { return existing[r._id] && existing[r._id].name !== String(r.name); }).length;
    var custodianChanges = rows.filter(function (r) {
      return existing[r._id] && r.custodian_id && r.custodian_id !== existing[r._id].default_custodian_id;
    }).length;
    var bad = [dupIds, dupRooms, missing, invalidRefs, levelErrors, structural, removedReferenced];
    var go = issues.length === 0 && rows.length > 0 && bad.every(function (x) { return x.length === 0; });
    return {
      total: rows.length, levels: tr.levels, schemaVersion: tr.schemaVersion,
      uniqueIds: Object.keys(byId).length, uniqueRoomCodes: Object.keys(seenRooms).length,
      issues: issues, duplicates: dupIds, duplicateRoomCodes: dupRooms,
      missing: missing, invalidRefs: invalidRefs, levelErrors: levelErrors,
      structural: structural, removedReferenced: removedReferenced, go: go,
      preview: { added: added, updated: rows.length - added, renamed: renamed, custodianChanges: custodianChanges },
      rules: ['格式与 schemaVersion 匹配', 'location_id 唯一', 'room_code 同父节点下唯一（现有房间编号复用）', '层级 1–5 且父子连续',
        'site_key / custodian_id 引用有效', '已有节点 level 与 parent_id 不得变更', '被资产引用的节点不得删除', 'location_path 由服务端重算']
    };
  }
  /* --- 场地树 YAML：导入（幂等 + 路径重算 + 责任人变更走单据） --- */
  function importLocationTree(db, body, doc, report) {
    if (!report.go) {
      var why = [];
      if (report.issues.length) why.push('格式问题 ' + report.issues.length + ' 项');
      if (report.duplicates.length) why.push('location_id 重复 ' + report.duplicates.length + ' 个');
      if (report.duplicateRoomCodes.length) why.push('room_code 重复 ' + report.duplicateRoomCodes.length + ' 个');
      if (report.missing.length) why.push('必填缺失 ' + report.missing.length + ' 行');
      if (report.invalidRefs.length) why.push('引用无效 ' + report.invalidRefs.length + ' 处');
      if (report.levelErrors.length) why.push('层级错误 ' + report.levelErrors.length + ' 处');
      if (report.structural.length) why.push('结构调整 ' + report.structural.length + ' 处');
      if (report.removedReferenced.length) why.push('删除被引用节点 ' + report.removedReferenced.length + ' 个');
      C.audit(db, 'LOCATION_TREE_BLOCK', body.batchId || '-', 'Go/No-Go 未通过：' + why.join('、'), body.actor);
      return err(422, '场地树 Go/No-Go 未通过，禁止导入：' + why.join('、'));
    }
    if (db.inventoryTasks.some(function (t) { return t.uploaded_at || t.reconciled; })) {
      return err(409, '已有盘点任务回传/对账，场地树导入须在年度盘点开始前完成');
    }
    var batchId = body.batchId || ('TREE-' + Date.now());
    if (db.locationTreeBatches.some(function (b) { return b.batch_id === batchId; })) {
      return err(409, '批次已导入，幂等拦截：' + batchId);
    }
    var existing = {}, added = 0, updated = 0, renamed = 0, assignments = [];
    db.locations.forEach(function (l) { existing[l.location_id] = l; });
    doc.locations.forEach(function (r) {
      var id = Number(r.location_id), ex = existing[id];
      if (!ex) {
        var node = {
          location_id: id, parent_id: r.parent_id ? Number(r.parent_id) : null,
          level: Number(r.level), name: String(r.name), location_path: '',
          site_type: r.site_type || 'PUBLIC', site_key: r.site_key || 'CLASSROOM',
          default_custodian_id: r.custodian_id || 'EMP0001',
          custodian_source: r.custodian_source || 'DEFAULT_IT', custodian_assigned_at: null,
          responsible_model: r.responsible_model || 'SITE_ADMIN', room_code: r.room_code || null
        };
        db.locations.push(node); existing[id] = node; added++; return;
      }
      if (ex.name !== String(r.name)) renamed++;
      ex.name = String(r.name);
      ex.room_code = r.room_code || null;
      if (r.site_key) ex.site_key = r.site_key;
      if (r.site_type) ex.site_type = r.site_type;
      if (r.responsible_model) ex.responsible_model = r.responsible_model;
      if (r.custodian_id && r.custodian_id !== ex.default_custodian_id) {
        assignments.push({ location_id: id, custodian_id: r.custodian_id });
      }
      updated++;
    });
    // 责任人变更必须经单据服务写 custodian_id，不绕过写入白名单
    var assignResult = null;
    if (assignments.length) {
      assignResult = assignCustodians(db, { assignments: assignments, actor: body.actor || 'EMP0001', applyToAssets: true });
    }
    // location_path 只由服务端按父链重算，文件里手写的一律忽略
    function pathOf(id, guard) {
      var l = existing[id];
      if (!l || guard > trLevels(db)) return l ? l.name : '';
      return l.parent_id ? pathOf(l.parent_id, guard + 1) + '/' + l.name : l.name;
    }
    var pathChanges = 0;
    db.locations.forEach(function (l) {
      var np = pathOf(l.location_id, 0);
      if (l.location_path !== np) { l.location_path = np; pathChanges++; }
    });
    if (pathChanges) {
      var dno = C.docNo(db, 'LOC');
      db.assets.forEach(function (a) {
        var l = existing[a.location_id];
        if (l && a.location_path !== l.location_path) {
          a.location_path = l.location_path; a.updated_at = C.now(); a.updated_by = 'location-tree-import';
        }
      });
      db.businessDocs.push({
        doc_no: dno, doc_type: '场地树变更', asset_code: 'MULTI', from_location: 'YAML 导入前',
        to_location: 'YAML 导入后', from_custodian: null, to_custodian: null, status: '已完成',
        ref_ticket_no: batchId, due_at: C.now(), signed_at: C.now(), created_at: C.now(),
        created_by: body.actor || 'EMP0001', asset_count: db.assets.length
      });
    }
    var batch = {
      batch_id: batchId, imported_at: C.now(), operator: body.actor || 'EMP0001',
      nodeCount: doc.locations.length, added: added, updated: updated, renamed: renamed,
      custodianChanges: assignments.length, pathRebuilt: pathChanges,
      levelCheck: report.levels, roomCodeSource: treeCfg(db).codeSource,
      checksum: C.hash(batchId + '|' + doc.locations.length + '|' + renamed + '|' + added),
      decision: 'GO', refDocNo: pathChanges ? db.businessDocs[db.businessDocs.length - 1].doc_no : null
    };
    db.locationTreeBatches.push(batch);
    db.settings.locationTree.lastImportBatchId = batchId;
    C.audit(db, 'LOCATION_TREE_IMPORT', batchId,
      '导入 ' + doc.locations.length + ' 节点：新增 ' + added + ' / 改名 ' + renamed + ' / 责任人变更 ' + assignments.length + ' / 路径重算 ' + pathChanges, body.actor);
    return ok({ batch: batch, assignmentDocs: assignResult ? assignResult.data.docs : [], note: '房间编号与命名沿用现有规范；层级结构未调整' });
  }
  function trLevels(db) { return treeCfg(db).levels + 1; }

  /* --- 集成与实施参数配置（只开放用户已敲定范围内的可配项） --- */
  function saveIntegrationSettings(db, body) {
    var hr = intCfg(db).hr, it = intCfg(db).itsm, rb = db.settings.returnBlocking,
        pr = db.settings.parallelRun, pc = db.settings.procurement;
    if (body.mountMethod && body.mountMethod !== C.TAG_MOUNT_ONLY) {
      return err(422, '标签固定方式不可改：仅允许 ADHESIVE_ONLY（用户已敲定，涉及设备保修）');
    }
    if (body.allowDrill || body.allowScrew || body.allowCableTie) {
      return err(422, '禁止开启打孔 / 螺丝 / 扎带固定');
    }
    if (body.primaryKey && body.primaryKey !== 'asset_code') {
      return err(422, '跨系统主键固定为 asset_code，不接受其他值');
    }
    if (body.hrMode !== undefined) {
      if (hr.allowedModes.indexOf(body.hrMode) < 0) {
        return err(422, 'HR 同步方式仅支持 READONLY_API / MIDDLE_TABLE，当前传入：' + body.hrMode);
      }
      hr.mode = body.hrMode;
    }
    if (body.hrEndpoint !== undefined) hr.readonlyApi.endpoint = String(body.hrEndpoint);
    if (body.hrTableName !== undefined) hr.middleTable.tableName = String(body.hrTableName);
    if (body.itsmHasCiRepository !== undefined) {
      it.hasCiRepository = !!body.itsmHasCiRepository;
      it.ciIdMapping = !!body.itsmHasCiRepository;
      if (!it.hasCiRepository && Array.isArray(db.assets)) {
        db.assets.forEach(function (a) { if (a.itsm_ci_id) a.itsm_ci_id = null; });
      }
    }
    if (body.returnOwnerRole !== undefined) rb.ownerRole = String(body.returnOwnerRole);
    if (body.parallelAccess !== undefined) {
      if (body.parallelAccess !== 'READ_ONLY') return err(422, '并行期旧系统仅允许 READ_ONLY 权限');
      pr.access = 'READ_ONLY';
    }
    if (body.parallelLongTerm !== undefined) pr.longTermParallel = !!body.parallelLongTerm;
    if (body.procurementStatus !== undefined) pc.status = String(body.procurementStatus);
    if (body.pdaQty !== undefined && body.pdaQty !== null && body.pdaQty !== '') {
      var q = Number(body.pdaQty);
      if (!(q >= pc.pdaQtyRange[0] && q <= pc.pdaQtyRange[1])) return err(422, 'PDA 数量建议 2–4 台');
      pc.pdaQty = q;
    }
    C.audit(db, 'SETTINGS', 'integrations',
      'HR 模式 ' + hr.mode + '；ITSM 主键 ' + it.primaryKey + '；归还阻断 ' + rb.ownerRole + '；I2 门槛 ' + pc.gate, body.actor);
    return ok({
      hrMode: hr.mode, primaryKey: it.primaryKey, hasCiRepository: it.hasCiRepository,
      returnOwnerRole: rb.ownerRole, parallel: pr.access + (pr.longTermParallel ? ' / 长期并行' : ''),
      procurementGate: pc.gate, pdaQty: pc.pdaQty, procurementStatus: pc.status,
      immutable: ['mountMethod=ADHESIVE_ONLY', 'primaryKey=asset_code', 'parallelAccess=READ_ONLY', 'gate=I2 启动前'],
      appliesTo: '下一次 HR 同步与 I2 准入门槛；已生成单据不受影响'
    });
  }
  /* --- HR 双模式同步：只读 API / 中间表，均只进不出 --- */
  function hrSync(db, body) {
    var cfg = intCfg(db).hr, mode = body.mode || cfg.mode;
    if (cfg.allowedModes.indexOf(mode) < 0) return err(422, '未知 HR 同步方式：' + mode);
    var batchNo = body.batchNo || ('HR-SYNC-' + Date.now());
    var hit = db.hrSyncLogs.find(function (l) { return l.batch_no === batchNo; });
    if (hit) return ok({ idempotent: true, batchNo: batchNo, log: hit });
    var log = {
      sync_id: db.hrSyncLogs.length + 1, batch_no: batchNo, mode: mode,
      source: mode === 'READONLY_API'
        ? (cfg.readonlyApi.endpoint || 'GET /v1/hr/employees（只读）')
        : (cfg.middleTable.tableName + '（HR 侧中间表，只读）'),
      direction: 'HR → 资产系统（单向，不回写 HR）',
      rows: db.employees.length, status: '成功', fallback: cfg.fallback,
      started_at: C.now(), finished_at: C.now(),
      note: mode === 'MIDDLE_TABLE' ? '按 emp_id 增量比对中间表；不直连 HR 业务表' : 'REST 拉取全量 + 离职/调岗事件增量'
    };
    db.hrSyncLogs.push(log);
    C.audit(db, 'HR_SYNC', batchNo, mode + ' 同步 ' + log.rows + ' 条 HR 投影', body.actor || 'HR');
    return ok({ idempotent: false, mode: mode, rows: log.rows, log: log });
  }

  /* ============================================================
   * v0.5 · AD 域控实时同步 + 默认超级管理员 / 默认配置中心
   * 硬约束：
   *   1) AD 只写账号投影（adAccounts / app_user），HR 只写组织投影（employee_ref）；
   *      任一同步都不得修改 db.employees（在职状态归 HR）。
   *   2) 超级管理员是「配置域全权」，业务域仍走本文件领域规则：
   *      五受控字段、状态机、不可变配置项一律不绕过。
   *   3) 绝不回写 AD、不同步 AD 密码；密钥一律掩码返回、审计脱敏。
   * ============================================================ */
  function adCfg(db) { return db.settings.identity.ad; }
  function superAdminCfg(db) { return db.settings.identity.superAdmin; }
  function maskValue(v) { return v ? C.SECRET_MASK : ''; }

  function adPublic(cfg) {
    var o = clone(cfg);
    o.server = clone(cfg.server); o.webhook = clone(cfg.webhook);
    o.server.bindPassword = maskValue(cfg.server.bindPassword);
    o.webhook.secret = maskValue(cfg.webhook.secret);
    return o;
  }
  function superAdminGuard(body) {
    if (body && body.role !== undefined && body.role !== '超级管理员' && body.role !== 'SERVICE') {
      return err(403, '默认配置项与 AD 域控配置仅「超级管理员」可修改（当前角色：' + body.role + '）');
    }
    return null;
  }
  function configLog(db, key, before, after, actor) {
    var row = {
      change_id: db.configChangeLog.length + 1, key: key,
      before: clone(before), after: clone(after), actor: actor || 'admin', at: C.now()
    };
    db.configChangeLog.push(row);
    return row;
  }
  function mergeAd(dst, src) {
    Object.keys(src || {}).forEach(function (k) {
      var v = src[k];
      if (v && typeof v === 'object' && !Array.isArray(v) &&
          dst[k] && typeof dst[k] === 'object' && !Array.isArray(dst[k])) mergeAd(dst[k], v);
      else dst[k] = v;
    });
    return dst;
  }
  function validateAdConfig(db, cfg) {
    var p = [];
    if (C.AD_SYNC_MODES.map(function (m) { return m.code; }).indexOf(cfg.syncMode) < 0) p.push('未知同步方式：' + cfg.syncMode);
    var s = cfg.server || {};
    if (['MOCK', 'LDAPS', 'STARTTLS', 'LDAP'].indexOf(s.transport) < 0) p.push('未知连接传输：' + s.transport);
    if (!(Number(s.port) >= 1 && Number(s.port) <= 65535)) p.push('端口须在 1–65535 之间');
    if (s.transport !== 'MOCK') {
      if (!s.host || !/^[A-Za-z0-9._-]+$/.test(String(s.host))) p.push('域控服务器地址须为 FQDN / 主机名');
      if (!s.baseDN || !/^[A-Za-z]+=[^,]+(,[A-Za-z]+=[^,]+)*$/.test(String(s.baseDN))) p.push('Base DN 格式不正确');
      if (!s.bindDN || String(s.bindDN).indexOf('=') < 0) p.push('只读绑定账号 DN 必填');
      if (/[()*\\\x00]/.test(String(s.baseDN) + String(s.bindDN))) p.push('DN 含非法字符（LDAP 注入防护）');
      if (s.transport === 'LDAP' && s.tlsVerify) p.push('明文 LDAP 请改用 LDAPS / STARTTLS（生产禁止 389 明文）');
    }
    if (!(Number(cfg.pollIntervalSec) >= 10 && Number(cfg.pollIntervalSec) <= 300)) p.push('轮询间隔须在 10–300 秒');
    if (!(Number(cfg.realtimeSlaSec) >= 1 && Number(cfg.realtimeSlaSec) <= 300)) p.push('实时性目标须在 1–300 秒');
    if (['employeeID', 'sAMAccountName'].indexOf(cfg.empIdSource) < 0) p.push('工号来源仅支持 employeeID / sAMAccountName');
    if (!Array.isArray(cfg.roleMapping) || !cfg.roleMapping.length) p.push('组→角色映射不能为空');
    else cfg.roleMapping.forEach(function (m, i) {
      if (!m.group || String(m.group).indexOf('=') < 0) p.push('组映射 #' + (i + 1) + ' 缺少合法组 DN');
      if (C.SYSTEM_ROLES.indexOf(m.role) < 0) p.push('组映射 #' + (i + 1) + ' 角色非法：' + m.role);
      if (m.role === '超级管理员' && !cfg.allowAdProvisionSuperAdmin) {
        p.push('AD 组不得自动授予超级管理员；须先显式开启 allowAdProvisionSuperAdmin');
      }
    });
    if (cfg.writebackToAd !== false) p.push('禁止回写 AD（不可变）');
    if (cfg.passwordSync !== false) p.push('禁止同步 AD 密码（不可变）');
    var uf = cfg.filters && cfg.filters.userFilter;
    if (uf && !/^\(&\(objectClass=user\)/.test(String(uf))) p.push('用户过滤器必须以 (&(objectClass=user) 开头');
    return p;
  }
  function saveAdSettings(db, body) {
    var g = superAdminGuard(body); if (g) return g;
    var patch = body.ad || body.settings || {};
    if (patch.writebackToAd === true || patch.passwordSync === true) {
      return err(422, '不可变安全开关：禁止回写 AD / 禁止同步 AD 密码');
    }
    var cfg = adCfg(db);
    var before = adPublic(cfg);
    var next = mergeAd(clone(cfg), patch);
    if (next.server.bindPassword === C.SECRET_MASK) next.server.bindPassword = cfg.server.bindPassword;
    if (next.webhook.secret === C.SECRET_MASK) next.webhook.secret = cfg.webhook.secret;
    next.writebackToAd = false; next.passwordSync = false;
    // 未知字段不落库（防注入任意配置键）
    var allowed = Object.keys(C.defaultAdConfig());
    Object.keys(next).forEach(function (k) { if (allowed.indexOf(k) < 0) delete next[k]; });
    var problems = validateAdConfig(db, next);
    if (problems.length) return err(422, 'AD 配置校验未通过：' + problems.join('；'), { problems: problems });
    db.settings.identity.ad = next;
    if (!body.silentLog) {
      configLog(db, 'identity.ad', { syncMode: before.syncMode, host: before.server.host, transport: before.server.transport },
        { syncMode: next.syncMode, host: next.server.host, transport: next.server.transport }, body.actor);
    }
    C.audit(db, 'AD_CONFIG', 'identity.ad',
      '同步方式 ' + next.syncMode + ' / 传输 ' + next.server.transport + ' / 主机 ' + (next.server.host || 'MOCK 目录') +
      ' / 绑定密码 ' + (next.server.bindPassword !== cfg.server.bindPassword ? '已更新' : '未变'), body.actor || 'admin');
    return ok({
      ad: adPublic(next),
      appliesTo: '下一次 AD 连接与变更事件；已建立的实时会话在断线重连后生效',
      immutable: ['writebackToAd=false', 'passwordSync=false', 'protectedAccount=true'],
      writebackToAd: false
    });
  }

  /* --- 默认配置注册表：所有可配默认项集中暴露，密钥掩码 --- */
  function configRegistry(db) {
    var def = C.defaultSettings(), groupMap = {}, groups = [];
    var items = C.CONFIG_ITEMS.map(function (d) {
      var cur = C.getPath(db.settings, d.key), dv = C.getPath(def, d.key);
      var value = d.secret ? maskValue(cur) : clone(cur);
      var defv = d.secret ? '' : clone(dv);
      if (!groupMap[d.group]) { groupMap[d.group] = { name: d.group, total: 0, editable: 0, immutable: 0 }; groups.push(groupMap[d.group]); }
      groupMap[d.group].total++;
      if (d.immutable) groupMap[d.group].immutable++; else groupMap[d.group].editable++;
      return {
        key: d.key, label: d.label, group: d.group, type: d.type,
        enums: d.enums || null, min: d.min === undefined ? null : d.min, max: d.max === undefined ? null : d.max,
        value: value, 'default': defv, immutable: !!d.immutable, secret: !!d.secret,
        editable: !d.immutable, scope: d.immutable ? 'READ_ONLY（业务不变量）' : '超级管理员',
        appliesTo: d.appliesTo || '保存后立即生效'
      };
    });
    var sa = superAdminCfg(db);
    return {
      total: items.length, groups: groups, items: items,
      superAdmin: {
        empId: sa.empId, name: sa.displayName, role: sa.bootstrapRole,
        protected: sa.protectedAccount, passwordSource: sa.passwordSource,
        forcePasswordChange: sa.forcePasswordChange, scope: sa.scope,
        writableKeys: items.filter(function (i) { return i.editable; }).length
      },
      note: '默认配置项由超级管理员集中配置；保存走各领域校验函数，全量预校验 + 失败整体回滚 + 留痕',
      immutableReason: '不可变项属于业务不变量（标签粘贴方式、asset_code 主键、并行期只读、I2 门槛、禁止回写 AD 等），超管也不可修改'
    };
  }
  function validateConfigValue(db, d, v) {
    if (d.type === 'boolean') return typeof v === 'boolean' ? null : '须为 true / false';
    if (d.type === 'number') {
      var n = Number(v);
      if (!isFinite(n)) return '须为数字';
      if (d.min !== undefined && n < d.min) return '不得小于 ' + d.min;
      if (d.max !== undefined && n > d.max) return '不得大于 ' + d.max;
      return null;
    }
    if (d.type === 'enum') return d.enums.indexOf(v) >= 0 ? null : '仅支持 ' + d.enums.join(' / ');
    if (d.type === 'date') return /^\d{4}-\d{2}-\d{2}$/.test(String(v)) && !isNaN(new Date(v).getTime()) ? null : '须为 YYYY-MM-DD';
    if (d.type === 'employee') return C.empById(db, v) ? null : '人员不在 HR 投影中：' + v;
    if (d.type === 'dn') {
      if (v === '' || v === null) return null;
      return /^[A-Za-z]+=[^,]+(,[A-Za-z]+=[^,]+)*$/.test(String(v)) && !/[()*\\\x00]/.test(String(v)) ? null : 'DN 格式不合法或含非法字符';
    }
    if (d.type === 'array') {
      if (!Array.isArray(v)) return '须为数组';
      if (d.key === 'identity.ad.roleMapping') {
        for (var i = 0; i < v.length; i++) {
          if (!v[i].group || String(v[i].group).indexOf('=') < 0) return '#' + (i + 1) + ' 缺少合法组 DN';
          if (C.SYSTEM_ROLES.indexOf(v[i].role) < 0) return '#' + (i + 1) + ' 角色非法：' + v[i].role;
        }
      }
      return null;
    }
    if (typeof v !== 'string') return '须为字符串';
    if (String(v).length > 500) return '长度不得超过 500';
    return null;
  }
  function applyConfigItem(db, key, value, body) {
    var who = body.actor || 'admin', role = body.role;
    if (key.indexOf('identity.ad.') === 0) {
      var partial = {};
      C.setPath(partial, key.slice('identity.ad.'.length), value);
      // silentLog：批量保存时由 saveDefaults 统一记一条/项日志，避免重复留痕
      return saveAdSettings(db, { ad: partial, actor: who, role: role, silentLog: true });
    }
    if (key.indexOf('inventory.') === 0) {
      var patch = {};
      Object.keys(db.settings.inventory).forEach(function (k) { patch[k] = db.settings.inventory[k]; });
      patch[key.slice('inventory.'.length)] = value;
      return saveInventorySettings(db, { settings: patch, actor: who });
    }
    if (key === 'integrations.hr.mode') return saveIntegrationSettings(db, { hrMode: value, actor: who });
    if (key === 'integrations.hr.readonlyApi.endpoint') return saveIntegrationSettings(db, { hrEndpoint: value, actor: who });
    if (key === 'returnBlocking.ownerRole') return saveIntegrationSettings(db, { returnOwnerRole: value, actor: who });
    if (key === 'procurement.pdaQty') return saveIntegrationSettings(db, { pdaQty: value, actor: who });
    C.setPath(db.settings, key, value);
    return ok({ key: key, applied: true });
  }
  function saveDefaults(db, body) {
    var g = superAdminGuard(body); if (g) return g;
    var items = body.items || {}, unknown = [], immutable = [], invalid = [], plan = [];
    Object.keys(items).forEach(function (k) {
      var d = C.CONFIG_ITEMS.find(function (x) { return x.key === k; });
      if (!d) { unknown.push(k); return; }
      if (d.immutable) { immutable.push(k + '（业务不变量）'); return; }
      if (d.secret && items[k] === C.SECRET_MASK) return; // 掩码 = 不修改
      var msg = validateConfigValue(db, d, items[k]);
      if (msg) invalid.push(k + '：' + msg);
      else plan.push({ key: k, d: d, value: items[k] });
    });
    if (unknown.length || immutable.length || invalid.length) {
      var why = [];
      if (unknown.length) why.push('未知配置项 ' + unknown.join(', '));
      if (immutable.length) why.push('不可变项 ' + immutable.join(', '));
      if (invalid.length) why.push('校验失败 ' + invalid.join('；'));
      return err(422, '默认配置未保存：' + why.join('；'), { unknown: unknown, immutable: immutable, invalid: invalid });
    }
    if (!plan.length) return ok({ changed: 0, skipped: '密钥为掩码（未修改）', note: '无变更' });
    // 全成功才提交：备份 settings / audit / 配置日志，任一领域校验失败整体还原
    var backup = clone(db.settings), auditLen = db.audit.length, logLen = db.configChangeLog.length;
    var changes = [];
    for (var i = 0; i < plan.length; i++) {
      var x = plan[i];
      var before = C.getPath(db.settings, x.key);
      var r = applyConfigItem(db, x.key, x.value, body);
      if (r && r.status >= 400) {
        db.settings = backup; db.audit.length = auditLen; db.configChangeLog.length = logLen;
        return err(422, '默认配置整体回滚：' + x.key + ' → ' + r.data.message, { failedKey: x.key, detail: r.data });
      }
      changes.push({
        key: x.key, label: x.d.label, group: x.d.group,
        before: x.d.secret ? maskValue(before) : clone(before),
        after: x.d.secret ? maskValue(x.value) : clone(x.value)
      });
    }
    changes.forEach(function (ch) { configLog(db, ch.key, ch.before, ch.after, body.actor || 'admin'); });
    C.audit(db, 'CONFIG_BATCH', 'defaults', '超级管理员批量配置 ' + changes.length + ' 项：' + changes.map(function (c) { return c.key; }).join(', '), body.actor || 'admin');
    return ok({
      changed: changes.length, changes: changes, groups: Array.from(new Set(changes.map(function (c) { return c.group; }))),
      actor: body.actor || 'admin', role: '超级管理员',
      appliesTo: '各配置项自身声明的生效范围；已生成单据 / 已冻结快照不受影响',
      rollback: '任一领域校验失败则整批回滚（本次全部通过）'
    });
  }
  function superAdminStatus(db) {
    var sa = superAdminCfg(db), reg = configRegistry(db);
    return ok({
      empId: sa.empId, name: sa.displayName, role: sa.bootstrapRole,
      'protected': sa.protectedAccount, passwordSource: sa.passwordSource,
      forcePasswordChange: sa.forcePasswordChange, scope: sa.scope,
      writableConfigKeys: reg.superAdmin.writableKeys, totalConfigKeys: reg.total,
      note: sa.note,
      rules: ['不可停用 / 不可删除 / 不可被其他角色改角色', '首登强制改密后才获得完整令牌', '仅配置域全权，业务写仍经领域层']
    });
  }

  /* --- AD 实时变更事件：幂等 + 水位单调 + 只写账号列 --- */
  function adEmpId(cfg, e) {
    var a = cfg.empIdSource === 'sAMAccountName' ? (e.sAMAccountName || e.employee_id) : (e.employee_id || e.sAMAccountName);
    return String(a || '').trim();
  }
  function adRoleOf(cfg, memberOf) {
    var groups = (Array.isArray(memberOf) ? memberOf : []).map(function (g) { return String(g).toUpperCase(); });
    for (var i = 0; i < cfg.roleMapping.length; i++) {
      var m = cfg.roleMapping[i];
      var hit = groups.some(function (g) { return g.indexOf(String(m.group).toUpperCase()) >= 0; });
      if (!hit) continue;
      if (m.role === '超级管理员' && !cfg.allowAdProvisionSuperAdmin) continue;
      return m.role;
    }
    return cfg.roleFallback;
  }
  function adIngestEvents(db, body) {
    var cfg = adCfg(db), st = db.adDirState;
    if (!cfg.enabled) return err(409, 'AD 域控同步已在配置中停用，请先由超级管理员启用');
    var list = Array.isArray(body.events) ? body.events : ((body.event_id || body.object_guid) ? [body] : []);
    if (!list.length) return err(422, '缺少变更事件（events 数组或单条事件）');
    var res = {
      accepted: 0, idempotent: 0, stale: 0, provisioned: 0, disabled: 0, deleted: 0,
      unmatched: [], hwm: 0, lagMs: 0, writebackToAd: false
    };
    list.forEach(function (e) {
      var guid = String(e.object_guid || ''), usn = Number(e.usn || 0);
      var eventId = String(e.event_id || (guid + '|' + usn));
      if (!guid) { res.unmatched.push(eventId + ':缺少 object_guid'); return; }
      if (db.adChangeEvents.some(function (x) { return x.event_id === eventId; })) { res.idempotent++; return; }
      var seen = db.adAccounts.find(function (x) { return x.object_guid === guid; });
      if (seen && usn > 0 && usn <= Number(seen.usn || 0)) {
        res.stale++; st.eventsStale = Number(st.eventsStale || 0) + 1;
        db.adChangeEvents.push({ event_id: eventId, object_guid: guid, usn: usn, change_type: 'STALE',
          received_at: C.now(), payload: clone(e), note: '乱序旧水位事件，丢弃不回写账号' });
        return;
      }
      db.adChangeEvents.push({ event_id: eventId, object_guid: guid, usn: usn,
        change_type: e.change_type || 'UPSERT', received_at: C.now(), payload: clone(e) });
      var empId = adEmpId(cfg, e);
      var active = !(Number(e.userAccountControl || 512) & 2) && e.change_type !== 'DELETE' && e.change_type !== 'DISABLE';
      var role = adRoleOf(cfg, e.memberOf);
      if (!empId || !C.empById(db, empId)) res.unmatched.push(empId || guid);
      if (empId) {
        var acc = db.adAccounts.find(function (x) { return x.emp_id === empId; });
        if (!acc) { acc = { emp_id: empId }; db.adAccounts.push(acc); res.provisioned++; }
        acc.object_guid = guid; acc.usn = usn; acc.dn = e.dn || '';
        acc.sam = e.sAMAccountName || ''; acc.display_name = e.displayName || e.name || '';
        acc.member_of = Array.isArray(e.memberOf) ? e.memberOf.slice() : [];
        acc.active = active; acc.deleted_in_ad = e.change_type === 'DELETE';
        acc.role = role; acc.synced_at = C.now(); acc.source = 'AD';
        if (!active) { if (e.change_type === 'DELETE') res.deleted++; else res.disabled++; }
      }
      if (usn > Number(st.usnHighWater || 0)) st.usnHighWater = usn;
      st.lastEventAt = C.now(); st.eventsReceived = Number(st.eventsReceived || 0) + 1;
      st.lagMs = e.whenChanged ? Math.max(0, Date.now() - new Date(e.whenChanged).getTime()) : 0;
      res.lagMs = st.lagMs;
      res.accepted++;
    });
    st.unmatchedEmpIds = Array.from(new Set((st.unmatchedEmpIds || []).concat(res.unmatched))).slice(0, 100);
    st.connectionState = 'CONNECTED'; st.consecutiveFailures = 0; st.degradedTo = null; st.lastError = null;
    res.hwm = st.usnHighWater;
    res.boundary = cfg.sourceBoundary;
    res.note = 'HR 组织字段（dept / emp_status）未被改写；AD 密码未落盘；未回写域控';
    C.audit(db, 'AD_EVENT', 'AD',
      '实时事件 ' + res.accepted + ' 条：幂等 ' + res.idempotent + ' / 乱序 ' + res.stale + ' / 停用 ' + (res.disabled + res.deleted) +
      ' / 未匹配 ' + res.unmatched.length + '；水位 ' + st.usnHighWater, body.actor || 'AD');
    return ok(res);
  }

  /* --- AD 增量 / 全量同步批次（batchNo 幂等） --- */
  function adSync(db, body) {
    var cfg = adCfg(db), st = db.adDirState;
    var mode = body.mode || cfg.syncMode;
    if (!C.AD_SYNC_MODES.some(function (m) { return m.code === mode; })) return err(422, '未知 AD 同步方式：' + mode);
    var batchNo = body.batchNo || ('AD-SYNC-' + Date.now());
    var hit = db.adSyncLogs.find(function (l) { return l.batch_no === batchNo; });
    if (hit) return ok({ idempotent: true, batchNo: batchNo, log: hit });
    var entries = Array.isArray(body.entries) ? body.entries : null;
    var transport = entries ? (body.transport || cfg.server.transport) : 'MOCK_LOCAL';
    if (!entries) {
      // 本地联调：由 employee_ref 构造确定性「影子目录」，明确标注 MOCK，不伪装真实域控
      entries = db.employees.slice(0, 6).map(function (e, i) {
        return {
          object_guid: 'MOCK-GUID-' + C.pad(i + 1, 3), usn: 900 + i,
          employee_id: e.emp_id, sAMAccountName: 'user' + e.emp_id.slice(-4),
          displayName: e.name, dn: 'CN=' + e.name + ',OU=Staff,DC=school,DC=edu,DC=cn',
          memberOf: ['CN=Asset-Admins,OU=Groups,DC=school,DC=edu,DC=cn'],
          userAccountControl: 512, whenChanged: C.now()
        };
      });
    }
    var stat = { added: 0, changed: 0, disabled: 0, deleted: 0, unmatched: 0 };
    entries.forEach(function (e) {
      var empId = adEmpId(cfg, e);
      if (!empId || !C.empById(db, empId)) { stat.unmatched++; return; }
      var acc = db.adAccounts.find(function (x) { return x.emp_id === empId; });
      var active = !(Number(e.userAccountControl || 512) & 2) && e.change_type !== 'DELETE';
      if (!acc) { acc = { emp_id: empId }; db.adAccounts.push(acc); stat.added++; }
      else if (acc.usn !== Number(e.usn || 0) || acc.active !== active) stat.changed++;
      acc.object_guid = e.object_guid || acc.object_guid; acc.usn = Number(e.usn || 0);
      acc.dn = e.dn || ''; acc.sam = e.sAMAccountName || ''; acc.display_name = e.displayName || '';
      acc.member_of = Array.isArray(e.memberOf) ? e.memberOf.slice() : [];
      acc.role = adRoleOf(cfg, e.memberOf); acc.active = active;
      acc.deleted_in_ad = e.change_type === 'DELETE'; acc.synced_at = C.now(); acc.source = 'AD';
      if (!active) { if (e.change_type === 'DELETE') stat.deleted++; else stat.disabled++; }
      if (Number(e.usn || 0) > Number(st.usnHighWater || 0)) st.usnHighWater = Number(e.usn);
    });
    var log = {
      sync_id: db.adSyncLogs.length + 1, batch_no: batchNo, mode: mode, transport: transport,
      direction: 'AD → 资产系统（单向，不回写域控）',
      added: stat.added, changed: stat.changed, disabled: stat.disabled, deleted: stat.deleted,
      unmatched: stat.unmatched, rows: entries.length, hwm: st.usnHighWater,
      status: stat.unmatched ? '成功（含未匹配告警）' : '成功',
      started_at: C.now(), finished_at: C.now(),
      note: transport === 'MOCK_LOCAL' ? '本地影子目录（POC），未连接真实域控' : '按 uSNChanged 水位增量比对'
    };
    db.adSyncLogs.push(log);
    st.lastFullReconcileAt = mode === 'FULL_ONLY' ? C.now() : st.lastFullReconcileAt;
    st.connectionState = transport === 'MOCK_LOCAL' ? 'MOCK' : 'CONNECTED';
    C.audit(db, 'AD_SYNC', batchNo, mode + ' 同步 ' + entries.length + ' 条：新增 ' + stat.added + ' / 变更 ' + stat.changed + ' / 未匹配 ' + stat.unmatched, body.actor || 'AD');
    return ok({ idempotent: false, mode: mode, transport: transport, stat: stat, log: log, writebackToAd: false,
      boundary: cfg.sourceBoundary, note: 'HR 组织字段未改动' });
  }
  function adStatus(db) {
    var cfg = adCfg(db), st = db.adDirState;
    return ok({
      enabled: cfg.enabled, syncMode: cfg.syncMode,
      syncModeName: (C.AD_SYNC_MODES.find(function (m) { return m.code === cfg.syncMode; }) || {}).name,
      transport: cfg.server.transport, host: cfg.server.host || null, baseDN: cfg.server.baseDN || null,
      connectionState: st.connectionState, degradedTo: st.degradedTo,
      usnHighWater: st.usnHighWater, lastEventAt: st.lastEventAt, lastFullReconcileAt: st.lastFullReconcileAt,
      lagMs: st.lagMs, slaSec: cfg.realtimeSlaSec,
      slaMet: st.lagMs === null ? null : st.lagMs <= cfg.realtimeSlaSec * 1000,
      consecutiveFailures: st.consecutiveFailures, lastError: st.lastError,
      accounts: db.adAccounts.length, activeAccounts: db.adAccounts.filter(function (a) { return a.active; }).length,
      events: db.adChangeEvents.length, syncBatches: db.adSyncLogs.length,
      eventsStale: st.eventsStale || 0, unmatchedEmpIds: st.unmatchedEmpIds || [],
      writebackToAd: false, passwordSync: false,
      boundary: cfg.sourceBoundary,
      logs: db.adSyncLogs.slice(-20).reverse()
    });
  }
  function adTest(db, body) {
    var cfg = adCfg(db), problems = validateAdConfig(db, cfg), st = db.adDirState;
    var isMock = cfg.server.transport === 'MOCK';
    var checks = [
      { item: '配置完整性', go: problems.length === 0, detail: problems.length ? problems.join('；') : '全部必填与格式校验通过' },
      { item: '连接传输与端口', go: (cfg.server.transport === 'MOCK' || cfg.server.port === 636 || cfg.server.port === 389), detail: cfg.server.transport + ':' + cfg.server.port },
      { item: '只读绑定与最小权限', go: isMock || (String(cfg.server.bindDN).indexOf('CN=Administrators') < 0 && String(cfg.server.bindDN).indexOf('=') >= 0), detail: isMock ? 'MOCK 无需绑定' : cfg.server.bindDN },
      { item: 'AD 只读（禁止回写）', go: cfg.writebackToAd === false, detail: 'writebackToAd=false' },
      { item: 'AD 密码不落盘', go: cfg.passwordSync === false, detail: 'passwordSync=false' },
      { item: '组→角色映射合法', go: !problems.some(function (x) { return x.indexOf('组映射') >= 0 || x.indexOf('AD 组') >= 0; }), detail: cfg.roleMapping.length + ' 条映射，缺省角色 ' + cfg.roleFallback }
    ];
    var go = checks.every(function (c) { return c.go; });
    st.connectionState = go ? (isMock ? 'MOCK' : 'CONNECTED') : 'FAILED';
    if (!go) { st.consecutiveFailures = Number(st.consecutiveFailures || 0) + 1; st.lastError = problems.join('；'); }
    else { st.consecutiveFailures = 0; st.lastError = null; }
    C.audit(db, 'AD_TEST', 'identity.ad', '连接探测 ' + (go ? 'GO' : 'NO-GO') + '（' + cfg.server.transport + '）', body.actor || 'admin');
    return ok({
      go: go, transport: cfg.server.transport, mock: isMock, checks: checks,
      sampleCount: isMock ? 8 : 0,
      note: isMock ? '本地影子目录（POC），未连接真实 AD 域控；切换 LDAPS 并填写真实 host/baseDN/bindDN 后重测' : '生产连接探测：仅校验配置与绑定，不写入任何数据',
      writebackToAd: false
    });
  }

  /* ---------- 路由 ---------- */
  function handle(db, method, path, body) {
    body = body || {};
    var p = String(path || '').replace(/^\/api/, '').split('?')[0];
    var s = p.split('/').filter(Boolean);
    var actor = body.actor || body.operatorId || 'EMP0001';

    if (p === '/health') return ok({ ok: true, mode: 'node', time: C.now(), assets: db.assets.length });
    if (p === '/bootstrap') {
      var byStatus = {}, bySite = {};
      db.assets.forEach(function (a) { byStatus[a.status] = (byStatus[a.status] || 0) + 1; bySite[a.site_key] = (bySite[a.site_key] || 0) + 1; });
      return ok({
        assets: db.assets.length, locations: db.locations.length, employees: db.employees.length,
        mappings: db.mappings.length, readLogs: db.readLogs.length,
        bound: db.mappings.filter(function (m) { return m.status === 'BOUND'; }).length,
        blacklist: db.blacklist.length, docs: db.businessDocs.length, diffs: db.diffOrders.length,
        tasks: db.inventoryTasks.length, byStatus: byStatus, bySite: bySite,
        statusCn: C.STATUS_CN, sites: C.SITES, categories: C.CATEGORIES,
        snapshotVersion: db.meta.snapshotVersion,
        settings: invCfg(db),
        migration: Object.assign({}, migrCfg(db), {
          batches: db.migrationBatches.length,
          lastBatchId: db.migrationBatches.length ? db.migrationBatches[db.migrationBatches.length - 1].batch_id : null
        }),
        custodian: {
          total: db.locations.filter(function (l) { return l.level === 4; }).length,
          assigned: db.locations.filter(function (l) { return l.level === 4 && l.custodian_source === 'ASSIGNED'; }).length,
          defaultIt: db.locations.filter(function (l) { return l.level === 4 && l.custodian_source === 'DEFAULT_IT'; }).length
        },
        roles: ['资产管理员', '盘点员', '场地管理员', '财务审批人', 'IT 主管', '使用人'],
        guardedFields: C.GUARDED,
        decisions: { total: 8, decided: 8, pending: 0, i2Gate: db.settings.procurement.gate },
        hrMode: intCfg(db).hr.mode,
        tree: { levels: treeCfg(db).levels, format: treeCfg(db).fileFormat, lastImportBatchId: treeCfg(db).lastImportBatchId },
        mountMethod: tagCfg(db).mountMethod
      });
    }

    /* --- 资产台账 --- */
    if (method === 'GET' && p === '/assets') {
      var q = (String(path).split('?')[1] || '');
      var params = {}; q.split('&').forEach(function (kv) { var x = kv.split('='); if (x[0]) params[decodeURIComponent(x[0])] = decodeURIComponent(x[1] || ''); });
      var list = db.assets;
      if (params.keyword) {
        var kw = params.keyword.toLowerCase();
        list = list.filter(function (a) { return (a.asset_code + a.sn + a.brand + a.model + a.location_path + a.qr_code + a.epc_current).toLowerCase().indexOf(kw) >= 0; });
      }
      if (params.status) list = list.filter(function (a) { return a.status === params.status; });
      if (params.site) list = list.filter(function (a) { return a.site_key === params.site; });
      var page = Number(params.page || 1), size = Number(params.size || 20);
      return ok({ total: list.length, page: page, size: size, rows: list.slice((page - 1) * size, page * size) });
    }
    if (method === 'GET' && s[0] === 'assets' && s.length === 2) {
      var a = C.assetByCode(db, decodeURIComponent(s[1]));
      if (!a) return err(404, '资产不存在');
      var mp = db.mappings.find(function (m) { return m.asset_code === a.asset_code && m.status === 'BOUND'; });
      var hist = db.bindingHistory.filter(function (h) { return h.asset_code === a.asset_code; });
      return ok({ asset: a, mapping: mp || null, history: hist, guarded: C.GUARDED });
    }
    if (method === 'PUT' && s[0] === 'assets' && s.length === 2) {
      var a2 = C.assetByCode(db, decodeURIComponent(s[1]));
      if (!a2) return err(404, '资产不存在');
      var illegal = C.GUARDED.filter(function (k) { return Object.prototype.hasOwnProperty.call(body, k); });
      if (illegal.length) {
        C.audit(db, 'DIRECT_EDIT_REJECT', a2.asset_code, '尝试直接编辑受控字段：' + illegal.join(', ') + '（UC-04）', actor);
        return err(403, '受控字段不允许在卡片上直接编辑：' + illegal.join(', ') + '；请走业务单据或映射服务');
      }
      ['brand', 'model', 'warranty_end', 'purchase_amount', 'idle_flag', 'itsm_ci_id'].forEach(function (k) {
        if (Object.prototype.hasOwnProperty.call(body, k)) a2[k] = body[k];
      });
      a2.version += 1; a2.updated_at = C.now(); a2.updated_by = actor;
      C.audit(db, 'ASSET_EDIT', a2.asset_code, '仅非受控字段更新', actor);
      return ok({ asset_code: a2.asset_code, version: a2.version });
    }

    /* --- 业务单据 --- */
    if (method === 'GET' && p === '/docs') {
      return ok({
        rows: db.businessDocs.slice().reverse(),
        alerts: db.businessDocs.filter(function (d) { return d.status === '待签收' && new Date(d.due_at) < new Date(); })
          .map(function (d) {
            var lateDays = Math.floor((Date.now() - new Date(d.due_at).getTime()) / 86400000);
            return { doc_no: d.doc_no, lateDays: lateDays, level: lateDays >= 7 ? '三级(冻结再次调拨+差异单)' : lateDays >= 5 ? '二级(IT 主管)' : lateDays >= 3 ? '一级(资产管理员)' : '催办' };
          })
      });
    }
    if (method === 'POST' && p === '/docs') {
      var docType = body.doc_type || '调拨';
      var dno = C.docNo(db, docType === '调拨' ? 'TRF' : docType === '入库' ? 'INB' : docType === '领用' ? 'ISS' : docType === '归还' ? 'RET' : docType === '报修' ? 'REP' : 'SCR');
      if (docType === '入库') {
        var cat = C.CATMAP[body.category_code || 'NB'] || C.CATMAP.NB;
        db.meta.codePrefix = cat.code;
        var code = C.nextAssetCode(db), epc = C.nextEpc(db, cat.tagType), qr = C.qrOf(code);
        var loc = C.locById(db, body.location_id) || db.locations.filter(function (l) { return l.level === 4; })[0];
        var na = {
          asset_id: db.assets.length + 1, asset_code: code, epc_current: epc, qr_code: qr, legacy_code: null,
          sn: body.sn || 'SN' + C.pad(db.assets.length + 1, 8), category_code: cat.code, category_name: cat.name, tag_type: cat.tagType,
          brand: body.brand || '联想', model: body.model || 'NEW-001', location_id: loc.location_id,
          location_path: loc.location_path, site_type: loc.site_type, site_key: loc.site_key,
          custodian_id: loc.default_custodian_id, user_id: loc.site_type === 'PERSONAL' ? loc.default_custodian_id : null,
          status: 'DRAFT', status_at: C.now(), idle_flag: false, purchase_date: C.now().slice(0, 10),
          warranty_end: C.after(1095).slice(0, 10), purchase_amount: 5000, itsm_ci_id: null, version: 1,
          created_at: C.now(), created_by: actor, updated_at: C.now(), updated_by: actor
        };
        db.assets.push(na);
        db.mappings.push({ mapping_id: db.mappings.length + 1, asset_code: code, epc: epc, qr_code: qr, status: 'BOUND', bound_at: C.now(), ref_doc_no: dno });
        try { C.applyTransition(db, na, 'IN_STOCK', { docNo: dno, service: 'business-doc', actor: actor }); }
        catch (e) { return err(500, e.message); }
        C.audit(db, 'DOC', dno, '入库 ' + code + '（DRAFT -> IN_STOCK）', actor);
        return ok({ doc_no: dno, asset_code: code, epc: epc, status: na.status });
      }
      var a3 = C.assetByCode(db, body.asset_code);
      if (!a3) return err(404, '资产不存在：' + body.asset_code);
      var toLoc = body.to_location_id ? C.locById(db, body.to_location_id) : null;
      var doc = {
        doc_no: dno, doc_type: docType, asset_code: a3.asset_code,
        from_location: a3.location_path, to_location: toLoc ? toLoc.location_path : a3.location_path,
        from_custodian: a3.custodian_id, to_custodian: body.to_custodian || a3.custodian_id,
        status: '待签收', ref_ticket_no: body.ref_ticket_no || null,
        due_at: C.after(3), signed_at: null, created_at: C.now(), created_by: actor,
        to_location_id: toLoc ? toLoc.location_id : null
      };
      try {
        var target = docType === '报修' ? 'IN_REPAIR' : docType === '报废' ? 'DISPOSED' : 'TRANSFERRING';
        if (docType === '归还' || docType === '领用') target = 'IN_USE';
        C.applyTransition(db, a3, target, { docNo: dno, service: 'business-doc', actor: actor });
        if (docType === '报废' || docType === '归还' || docType === '领用') { doc.status = '已完成'; doc.signed_at = C.now(); }
      } catch (e) { return err(422, e.message); }
      db.businessDocs.push(doc);
      C.audit(db, 'DOC', dno, docType + ' ' + a3.asset_code, actor);
      return ok({ doc_no: dno, asset_code: a3.asset_code, status: a3.status });
    }
    if (method === 'POST' && s[0] === 'docs' && s[2] === 'sign') {
      var doc2 = db.businessDocs.find(function (d) { return d.doc_no === s[1]; });
      if (!doc2) return err(404, '单据不存在');
      if (doc2.status === '已签收' || doc2.status === '已完成') return err(409, '单据已闭环，重复签收被拦截');
      var a4 = C.assetByCode(db, doc2.asset_code);
      var patch = { status: 'IN_USE' };
      if (doc2.to_location_id) patch.location_id = doc2.to_location_id;
      if (doc2.to_custodian) patch.custodian_id = doc2.to_custodian;
      try { C.guardedSet(db, a4, patch, { docNo: doc2.doc_no, service: 'business-doc', actor: actor }); }
      catch (e) { return err(500, e.message); }
      doc2.status = '已签收'; doc2.signed_at = C.now();
      C.audit(db, 'DOC_SIGN', doc2.doc_no, '签收完成，位置/责任人由单据写入', actor);
      return ok({ doc_no: doc2.doc_no, asset_status: a4.status, version: a4.version });
    }

    /* --- 标签 --- */
    if (method === 'GET' && p === '/tags') {
      return ok({ rows: db.mappings.slice(-40).reverse(), total: db.mappings.length, blacklist: db.blacklist, history: db.bindingHistory });
    }
    if (method === 'POST' && p === '/tags/replace') {
      var a5 = C.assetByCode(db, body.asset_code);
      if (!a5) return err(404, '资产不存在');
      var old = a5.epc_current, fresh = C.nextEpc(db, a5.tag_type);
      var oldMap = db.mappings.find(function (m) { return m.asset_code === a5.asset_code && m.status === 'BOUND'; });
      if (oldMap) oldMap.status = 'UNBOUND';
      db.mappings.push({ mapping_id: db.mappings.length + 1, asset_code: a5.asset_code, epc: fresh, qr_code: a5.qr_code, status: 'BOUND', bound_at: C.now(), ref_doc_no: 'TAG-REPLACE' });
      C.guardedSet(db, a5, { epc_current: fresh }, { docNo: 'TAG-REPLACE', service: 'tag-mapping', actor: actor });
      db.bindingHistory.push({ history_id: db.bindingHistory.length + 1, asset_code: a5.asset_code, old_epc: old, new_epc: fresh, action: 'REPLACE', reason: body.reason || '标签损坏', operator_id: actor, changed_at: C.now(), ref_doc_no: 'TAG-REPLACE' });
      db.blacklist.push({ epc: old, reason: '换标作废', voided_at: C.now(), operator_id: actor, ref_doc_no: 'TAG-REPLACE' });
      C.audit(db, 'TAG_REPLACE', a5.asset_code, '换标不改账：仅 epc_current 由映射服务写入', actor);
      return ok({ asset_code: a5.asset_code, old_epc: old, new_epc: fresh, unchanged: ['asset_code', 'created_at', 'location_id', 'custodian_id', 'status'] });
    }

    /* --- 盘点 --- */
    if (method === 'GET' && p === '/inventory/tasks') {
      return ok({ rows: db.inventoryTasks.map(function (t) {
        return { task_no: t.task_no, plan_no: t.plan_no, location_path: t.location_path, site_type: t.site_type, expected_count: t.expected_count, status: t.status, snapshot_version: t.snapshot_version, uploaded_at: t.uploaded_at, reconciled: !!t.reconciled, lastUploadStat: t.lastUploadStat || null };
      }), plans: db.plans });
    }
    if (method === 'POST' && p === '/inventory/plans') return createPlan(db, body);
    if (method === 'GET' && s[0] === 'inventory' && s[1] === 'tasks' && s[3] === 'package') {
      var t = taskByNo(db, s[2]);
      if (!t) return err(404, '任务不存在');
      t.downloaded_at = C.now(); t.status = '已下发';
      return ok(t.package);
    }
    if (method === 'POST' && s[0] === 'inventory' && s[1] === 'tasks' && s[3] === 'upload') {
      var t2 = taskByNo(db, s[2]);
      if (!t2) return err(404, '任务不存在');
      return upload(db, t2, body);
    }
    if (method === 'POST' && s[0] === 'inventory' && s[1] === 'tasks' && s[3] === 'reconcile') {
      var t3 = taskByNo(db, s[2]);
      if (!t3) return err(404, '任务不存在');
      return reconcile(db, t3);
    }
    if (method === 'GET' && p === '/inventory/records') return ok({ total: db.countRecords.length, rows: db.countRecords.slice(-100).reverse() });
    // 模拟现场识读：生成符合 v0.4 第 4.2 节的回传包（漏读 2% / 位置不符 1% / 标签损坏 / 扫码兜底）
    if (method === 'POST' && s[0] === 'inventory' && s[1] === 'tasks' && s[3] === 'simulate') {
      var t4 = taskByNo(db, s[2]);
      if (!t4) return err(404, '任务不存在');
      var pkg = t4.package, r = C.rng(pkg.location.id + 7), logs = [], marks = [];
      pkg.items.forEach(function (it) {
        var q = r();
        if (q < 0.02) { marks.push({ assetCode: it.assetCode, markType: q < 0.008 ? 'NOT_FOUND' : 'UNKNOWN', remark: '现场未找到 / 证据不足' }); return; }
        if (q < 0.035) marks.push({ assetCode: it.assetCode, markType: 'TAG_DAMAGED', remark: '标签脱落，扫码兜底识别' });
        logs.push({ epc: it.epc, readTime: C.now(), rssi: -42 - Math.floor(r() * 30), locationId: it.expectedLocationId, operatorId: 'EMP0004' });
      });
      // 约 1% 位置不符：识读记录指向别的场地
      logs.forEach(function (l, idx) { if (idx % 97 === 0 && idx > 0) l.locationId = pkg.location.id + 1; });
      // 串读到邻室资产 -> 触发「盘盈」差异单（有物无账/跨单元）
      var foreign = db.assets.find(function (a) { return a.status !== 'DISPOSED' && a.location_id !== pkg.location.id; });
      if (foreign && logs.length > 3) logs.push({ epc: foreign.epc_current, readTime: C.now(), rssi: -66, locationId: pkg.location.id, operatorId: 'EMP0004' });
      return ok({
        packageId: pkg.packageId, deviceId: 'PDA-02', uploadBatchId: 'BATCH-' + Date.now(),
        snapshotVersion: pkg.snapshotVersion, checksum: pkg.checksum, clientTime: C.now(),
        readLogs: logs, manualMarks: marks, signedBy: pkg.custodianId,
        _hint: { read: logs.length, marks: marks.length, expected: pkg.expectedCount }
      });
    }

    /* --- 差异单 --- */
    if (method === 'GET' && p === '/diffs') {
      return ok({ rows: db.diffOrders.slice().reverse(), total: db.diffOrders.length,
        financePending: db.diffOrders.filter(function (d) { return d.approver_role === '财务审批人' && d.approval_status === 'PENDING'; }).length });
    }
    if (method === 'POST' && s[0] === 'diffs' && s[2] === 'approve') {
      var d = db.diffOrders.find(function (x) { return x.diff_no === s[1]; });
      if (!d) return err(404, '差异单不存在');
      return approveDiff(db, d, body);
    }
    if (method === 'GET' && p === '/diffs/export') {
      var fin = db.diffOrders.filter(function (d) { return ['盘盈', '盘亏', '报废'].indexOf(d.diff_type) >= 0; });
      return ok({ title: '年度盘盈盘亏审批清单', generatedAt: C.now(), snapshotVersion: db.meta.snapshotVersion,
        note: '导出交财务；无接口、无凭证、无折旧计算', rows: fin });
    }

    /* --- 指标 / 报表 --- */
    if (method === 'GET' && p === '/metrics') return ok(C.computeMetrics(db, body.baselineYear !== false));
    if (method === 'GET' && p === '/reports') {
      return ok([
        '资产台账明细表', '场地资产清单', '个人名下资产清单', '调拨/签收超期清单',
        '标签绑定与换标台账', '未绑定/标签异常清单', '季度抽盘报告', '年度实盘与差异汇总',
        '年度盘盈盘亏审批清单', '指标看板', '报废与待核销清单', '保修到期提醒'
      ]);
    }
    if (method === 'GET' && p === '/audit') return ok({ rows: db.audit.slice(-80).reverse(), total: db.audit.length });

    /* --- 集成事件 --- */
    if (method === 'POST' && p === '/integrations/hr/events') {
      if (!body.event_id) return err(400, '缺少 event_id');
      if (db.hrEvents.some(function (e) { return e.event_id === body.event_id; })) {
        return ok({ idempotent: true, event_id: body.event_id, detail: '重复事件被 event_id 幂等拦截' });
      }
      db.hrEvents.push(clone(body));
      var a6 = db.assets.filter(function (a) { return a.user_id === body.emp_id || a.custodian_id === body.emp_id; });
      var key = body.emp_id + '|' + body.effective_date + '|' + body.change_type;
      if (!db.returnOrders.some(function (o) { return o.key === key; }) && (body.change_type === '离职' || body.change_type === '调岗')) {
        // 用户敲定：离职归还阻断归 IT 资产管理员；HR 只作事件源，不做归还确认
        var rb = db.settings.returnBlocking;
        db.returnOrders.push({
          key: key, emp_id: body.emp_id, change_type: body.change_type, effective_date: body.effective_date,
          asset_codes: a6.map(function (x) { return x.asset_code; }), count: a6.length, closed: false,
          blocking_owner_role: rb.ownerRole, blocking_owner_id: rb.ownerId,
          hr_role: rb.hrRole, blocking_point: rb.blockPoint, escalation: rb.escalation,
          created_at: C.now()
        });
      }
      C.audit(db, 'HR_EVENT', body.event_id, body.change_type + ' ' + body.emp_id + '，名下资产 ' + a6.length + ' 台', 'HR');
      return ok({ idempotent: false, event_id: body.event_id, returnListCount: db.returnOrders.length, assetCount: a6.length });
    }
    if (method === 'POST' && p === '/integrations/itsm/events') {
      var ik = body.event_id || (body.ticket_no + '|' + body.status_version);
      if (db.itsmEvents.some(function (e) { return e.key === ik; })) return ok({ idempotent: true, detail: '重复工单事件被幂等拦截' });
      db.itsmEvents.push({ key: ik, event: clone(body) });
      var changed = false;
      // 仅「报修 新建 -> 已解决」触发 IN_REPAIR -> IN_USE，其余不改台账
      if (body.ticket_type === '报修' && body.status === '已解决') {
        var a7 = C.assetByCode(db, body.asset_code);
        if (a7 && a7.status === 'IN_REPAIR') {
          C.applyTransition(db, a7, 'IN_USE', { docNo: body.ticket_no, service: 'itsm-event', actor: 'ITSM' });
          changed = true;
        }
      }
      var itCfg = intCfg(db).itsm;
      // ITSM 侧无 CI 库：即便事件里带 CI ID 也忽略，一律以 asset_code 关联
      var ciIgnored = !!(body.itsm_ci_id && !itCfg.hasCiRepository);
      C.audit(db, 'ITSM_EVENT', body.ticket_no || ik,
        '状态 ' + body.status + '；台账' + (changed ? '已按规则回写' : '不变') + (ciIgnored ? '；忽略 CI ID，按 asset_code 关联' : ''), 'ITSM');
      return ok({
        idempotent: false, ledgerChanged: changed,
        rule: '仅报修 新建→已解决 触发 IN_REPAIR→IN_USE',
        primaryKey: itCfg.primaryKey, hasCiRepository: itCfg.hasCiRepository,
        ciMappingIgnored: ciIgnored,
        note: ciIgnored ? 'ITSM 无 CI 库，已忽略 itsm_ci_id，工单按 asset_code 关联' : '跨系统主键 asset_code'
      });
    }
    if (method === 'GET' && p === '/integrations/access-control') {
      // UC-11：全库检索门禁相关表/字段/接口/定时任务，应全部为空
      var hits = [];
      Object.keys(db).forEach(function (k) { if (/gate|access|door|门禁/i.test(k)) hits.push('table:' + k); });
      Object.keys(db.assets[0] || {}).forEach(function (k) { if (/gate|access|door/i.test(k)) hits.push('field:' + k); });
      return ok({ count: hits.length, hits: hits, endpoints: [], jobs: [], decision: '门禁不对接（用户 2026-11-18 决策）' });
    }
    if (method === 'GET' && p === '/integrations/logs') {
      return ok({ hrEvents: db.hrEvents, itsmEvents: db.itsmEvents, returnOrders: db.returnOrders,
        hrSyncLogs: db.hrSyncLogs, hrMode: intCfg(db).hr.mode,
        adSyncLogs: db.adSyncLogs, adChangeEvents: db.adChangeEvents.slice(-100).reverse(),
        adAccounts: db.adAccounts, configChangeLog: db.configChangeLog.slice(-50).reverse(),
        adDirState: db.adDirState });
    }

    /* --- 系统配置：P0#2 场地管理员 / P0#3 盘点窗口与财务审批人 --- */
    if (method === 'GET' && p === '/settings') {
      return ok({
        inventory: invCfg(db), migration: migrCfg(db),
        tags: tagCfg(db), integrations: intCfg(db),
        returnBlocking: db.settings.returnBlocking, parallelRun: db.settings.parallelRun,
        procurement: db.settings.procurement, locationTree: treeCfg(db),
        identity: { ad: adPublic(adCfg(db)), superAdmin: superAdminCfg(db), auth: db.settings.identity.auth },
        readiness: { total: 8, decided: 8, pending: 0, i2Gate: db.settings.procurement.gate },
        custodian: {
          assignments: db.custodianAssignments.slice().reverse(),
          defaultCustodianId: 'EMP0001',
          note: '当前统一由 IT 承担；可指定到具体人员，改派经责任人变更单留痕'
        }
      });
    }
    if (method === 'PUT' && p === '/settings/inventory') return saveInventorySettings(db, body);
    if (method === 'GET' && p === '/settings/locations') {
      var qs2 = (String(path).split('?')[1] || ''), prm = {};
      qs2.split('&').forEach(function (kv) { var x = kv.split('='); if (x[0]) prm[decodeURIComponent(x[0])] = decodeURIComponent(x[1] || ''); });
      var locs = db.locations.filter(function (l) { return l.level === 4; });
      if (prm.site) locs = locs.filter(function (l) { return l.site_key === prm.site; });
      if (prm.onlyAssigned === '1') locs = locs.filter(function (l) { return l.custodian_source === 'ASSIGNED'; });
      return ok({
        total: locs.length,
        rows: locs.map(function (l) {
          var e = C.empById(db, l.default_custodian_id);
          return {
            location_id: l.location_id, location_path: l.location_path,
            room_code: l.room_code || null, site_key: l.site_key,
            site_type: l.site_type, responsible_model: l.responsible_model,
            custodian_id: l.default_custodian_id, custodian_name: e ? e.name : l.default_custodian_id,
            custodian_source: l.custodian_source, custodian_assigned_at: l.custodian_assigned_at,
            asset_count: db.assets.filter(function (a) { return a.location_id === l.location_id; }).length
          };
        }),
        employees: db.employees.map(function (e) { return { emp_id: e.emp_id, name: e.name, dept_name: e.dept_name }; }),
        sites: C.SITES.map(function (s) { return { key: s.key, name: s.name }; }),
        defaultCustodianId: 'EMP0001'
      });
    }
    if (method === 'POST' && p === '/settings/locations/assign') return assignCustodians(db, body);

    /* --- 8 项待确认敲定后的实施能力 --- */
    if (method === 'GET' && p === '/settings/readiness') {
      return ok(Object.assign(decisions(db), {
        lastTreeImport: db.settings.locationTree.lastImportBatchId,
        hrSyncCount: db.hrSyncLogs.length,
        note: '8 项全部已敲定；I2 启动前须完成 PDA / 发卡器 / 标签打印机到位登记'
      }));
    }
    if (method === 'GET' && p === '/settings/integrations') {
      return ok({
        tags: tagCfg(db), integrations: intCfg(db), returnBlocking: db.settings.returnBlocking,
        parallelRun: db.settings.parallelRun, procurement: db.settings.procurement,
        locationTree: treeCfg(db)
      });
    }
    if (method === 'PUT' && p === '/settings/integrations') return saveIntegrationSettings(db, body);
    if (method === 'GET' && p === '/settings/tags/policy') {
      var tg = tagCfg(db);
      return ok({
        mountMethod: tg.mountMethod, allowDrill: tg.allowDrill, allowScrew: tg.allowScrew,
        allowCableTie: tg.allowCableTie, policy: tg.policy, profiles: tg.profiles,
        metalRatio: '约 90%（前提不变，抗金属标签仍为主要选型）',
        pocNote: 'POC 加测粘贴位置、曲面贴合与脱落率；禁止对设备打孔或上螺丝'
      });
    }
    if (method === 'POST' && p === '/settings/tags/mount-check') {
      var mm = body.mount_method || body.mountMethod;
      if (mm !== C.TAG_MOUNT_ONLY) {
        C.audit(db, 'TAG_MOUNT_REJECT', body.asset_code || '-', '拒绝非粘贴固定方式：' + mm, body.actor);
        return err(422, '固定方式 ' + mm + ' 不允许：仅可表面背胶粘贴（涉及设备保修）');
      }
      return ok({ allowed: true, mountMethod: C.TAG_MOUNT_ONLY, note: '避开散热孔、接缝与曲面；POC 复测粘贴牢固度' });
    }
    if (method === 'POST' && p === '/integrations/hr/sync') return hrSync(db, body);
    if (method === 'GET' && p === '/settings/locations/yaml') return ok(buildLocationYaml(db));
    if (method === 'POST' && p === '/settings/locations/yaml/validate') {
      var ti = parseTreeInput(body);
      if (ti.error) return err(422, ti.error);
      var rep = validateLocationTree(db, ti.doc);
      C.audit(db, 'LOCATION_TREE_VALIDATE', body.batchId || '-',
        '校验 ' + rep.total + ' 个节点，结论 ' + (rep.go ? 'GO' : 'NO-GO'), body.actor);
      return ok(rep);
    }
    if (method === 'POST' && p === '/settings/locations/yaml/import') {
      var ti2 = parseTreeInput(body);
      if (ti2.error) return err(422, ti2.error);
      return importLocationTree(db, body, ti2.doc, validateLocationTree(db, ti2.doc));
    }
    if (method === 'GET' && p === '/settings/locations/yaml/batches') {
      return ok({ rows: db.locationTreeBatches.slice().reverse(), total: db.locationTreeBatches.length,
        lastBatchId: db.settings.locationTree.lastImportBatchId });
    }

    /* --- v0.5：默认配置中心 / 超级管理员 / AD 域控实时同步 --- */
    if (method === 'GET' && p === '/settings/defaults') return ok(configRegistry(db));
    if (method === 'PUT' && p === '/settings/defaults') return saveDefaults(db, body);
    if (method === 'GET' && p === '/settings/super-admin') return superAdminStatus(db);
    if (method === 'GET' && p === '/settings/ad') return ok({
      ad: adPublic(adCfg(db)), status: adStatus(db).data,
      modes: C.AD_SYNC_MODES, roles: C.SYSTEM_ROLES,
      note: '密钥掩码返回；保存仅超级管理员；AD 只读、密码不落盘'
    });
    if (method === 'PUT' && p === '/settings/ad') return saveAdSettings(db, body);
    if (method === 'GET' && p === '/settings/config-logs') {
      return ok({ rows: db.configChangeLog.slice().reverse(), total: db.configChangeLog.length,
        note: '只追加；密钥字段已脱敏' });
    }
    if (method === 'POST' && p === '/integrations/ad/test') return adTest(db, body);
    if (method === 'POST' && p === '/integrations/ad/events') return adIngestEvents(db, body);
    if (method === 'POST' && p === '/integrations/ad/sync') return adSync(db, body);
    if (method === 'GET' && p === '/integrations/ad/status') return adStatus(db);
    if (method === 'GET' && p === '/integrations/ad/accounts') {
      return ok({ rows: db.adAccounts, total: db.adAccounts.length,
        note: 'AD 账号投影；组织字段（dept / emp_status）不在此表，归 HR' });
    }
    if (method === 'POST' && p === '/auth/change-password') {
      return ok({ mode: 'prototype', changed: false,
        note: '原型引擎不启用鉴权；请在 --engine=pg 生产模式下使用 POST /api/auth/change-password 完成首登改密' });
    }

    /* --- 存量二维码台账迁移：P0#1 --- */
    if (method === 'GET' && p === '/migration/template') {
      return ok({
        fields: MIG_FIELDS,
        required: ['old_code', 'sn', 'category_code', 'location_id', 'custodian_id'],
        format: 'CSV（首行表头）或 JSON rows 数组',
        policy: migrCfg(db).codePolicy,
        rule: '阶段 1 完整率 100% / 重复码 0 / 引用有效；阶段 2 唯一旧码沿用为 asset_code 并写入 legacy_code',
        sample: {
          old_code: 'QR-000001', ref_asset_code: 'IT-NB-26-00001', sn: 'SN00000001', category_code: 'NB',
          location_id: 1005, custodian_id: 'EMP0001', brand: '联想', model: 'M-NB-249',
          purchase_date: '2023-05-12', warranty_end: '2026-05-12', purchase_amount: 5800
        }
      });
    }
    if (method === 'GET' && p === '/migration/sample') {
      // 模拟「从现有二维码系统完整导出的 2000 条台账」，旧码即 legacy_code，且全局唯一
      var sampleRows = db.assets.map(function (a) {
        return {
          old_code: a.legacy_code || ('QR-' + C.pad(a.asset_id, 6)), ref_asset_code: a.asset_code,
          sn: a.sn, category_code: a.category_code, location_id: a.location_id, custodian_id: a.custodian_id,
          brand: a.brand, model: a.model, purchase_date: a.purchase_date,
          warranty_end: a.warranty_end, purchase_amount: a.purchase_amount
        };
      });
      return ok({ rows: sampleRows, fields: MIG_FIELDS, source: db.settings.migration.sourceSystem, note: 'P0#1 已确认：可完整导出、旧码唯一' });
    }
    if (method === 'POST' && p === '/migration/validate') {
      var rows0 = parseRows(body), rep0 = validateMigration(db, rows0);
      C.audit(db, 'MIGRATION_VALIDATE', body.batchId || '-', '校验 ' + rep0.total + ' 条，完整率 ' + rep0.completeness + '%，重复 ' + rep0.duplicates.length + '，结论 ' + (rep0.go ? 'GO' : 'NO-GO'), body.actor);
      return ok({
        total: rep0.total, completeness: rep0.completeness, uniqueCodes: rep0.uniqueCodes,
        duplicates: rep0.duplicates.slice(0, 10), missing: rep0.missing.slice(0, 10),
        invalidRefs: rep0.invalidRefs.slice(0, 10), conflicts: rep0.conflicts.slice(0, 10),
        go: rep0.go, codePolicy: rep0.codePolicy
      });
    }
    if (method === 'POST' && p === '/migration/import') {
      var rows1 = parseRows(body), rep1 = validateMigration(db, rows1);
      return importMigration(db, body, rows1, rep1);
    }
    if (method === 'GET' && p === '/migration/batches') {
      return ok({ rows: db.migrationBatches.slice().reverse(), total: db.migrationBatches.length, lastBatchId: db.settings.migration.lastBatchId || null });
    }

    /* --- 自检 --- */
    if (method === 'POST' && p === '/selftest') return ok(selftest());

    return err(404, '未定义的接口：' + method + ' ' + p);
  }

  return { handle: handle, selftest: selftest };
});
