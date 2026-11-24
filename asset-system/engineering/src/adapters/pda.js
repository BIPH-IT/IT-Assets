/* =============================================================================
 * PDA 现场作业适配器（I2）
 * 现场固定 2 台 PDA（用户 2026-11-19 敲定 PDA 数量 2 台）：PDA-01 / PDA-02。
 * 硬约束：设备时钟偏差 > 5 分钟拒绝作业（否则 3 秒去抖窗口与幂等键同时失效）；
 *        任务包 checksum 不符拒绝；照片走独立通道，不阻塞识读数据。
 * RFID SDK 由厂商提供；这里只定义适配器接口与校验，不含真实 SDK 调用。
 * ============================================================================= */
'use strict';
const crypto = require('crypto');

const PDA_QTY = 2;                       // 用户敲定：2 台
const DEVICE_IDS = ['PDA-01', 'PDA-02'];
const MAX_SKEW_MS = 5 * 60 * 1000;
const DEBOUNCE_MS = 3000;

function checksum(pkg) {
  const canonical = JSON.stringify({
    packageId: pkg.packageId || pkg.package_id,
    taskNo: pkg.taskNo || pkg.task_no,
    snapshotVersion: pkg.snapshotVersion || pkg.snapshot_version,
    items: pkg.items || []
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function checkClock(clientTime) {
  const skew = Date.now() - new Date(clientTime).getTime();
  return { ok: Number.isFinite(skew) && Math.abs(skew) <= MAX_SKEW_MS, skewMs: skew, maxSkewMs: MAX_SKEW_MS };
}

function checkPackage(pkg) {
  if (!pkg || !pkg.deviceId || DEVICE_IDS.indexOf(pkg.deviceId) < 0) {
    return { go: false, reason: '设备未登记或超出 2 台 PDA 清单：' + (pkg && pkg.deviceId) };
  }
  const ck = checkClock(pkg.clientTime);
  if (!ck.ok) return { go: false, reason: 'PDA 时钟偏差 ' + Math.round(ck.skewMs / 1000) + ' 秒，超过 5 分钟，拒绝作业' };
  const expect = checksum(pkg);
  if (pkg.checksum && pkg.checksum !== expect) return { go: false, reason: '任务包 checksum 不符（可能被篡改或版本不一致）' };
  return { go: true, deviceId: pkg.deviceId, checksum: expect, skewMs: ck.skewMs, debounceMs: DEBOUNCE_MS };
}

/** 幂等键：与领域层 upload 口径完全一致 */
function idemKey(deviceId, epc, readTime, taskNo) {
  return [deviceId, epc, String(readTime).slice(0, 19), taskNo].join('|');
}

/** RFID 读写器适配器接口（厂商 SDK 实现此接口后注入） */
class RfidReaderAdapter {
  constructor(driver) { this.driver = driver || null; }
  async connect() { if (!this.driver) throw new Error('RFID_SDK_NOT_INSTALLED'); return this.driver.connect(); }
  async inventory() { if (!this.driver) throw new Error('RFID_SDK_NOT_INSTALLED'); return this.driver.inventory(); }
  async writeEpc(epc) { if (!this.driver) throw new Error('RFID_SDK_NOT_INSTALLED'); return this.driver.writeEpc(epc); }
}

module.exports = { PDA_QTY, DEVICE_IDS, MAX_SKEW_MS, DEBOUNCE_MS, checksum, checkClock, checkPackage, idemKey, RfidReaderAdapter };
