/* =============================================================================
 * ITSM 事件适配器（I4）
 * 用户 2026-11-19 敲定：ITSM 侧没有 CI 库，跨系统唯一主键恒为 asset_code。
 * 本适配器负责：① 丢弃事件里任何 CI ID 字段；② 只放行报修状态变更；
 * ③ 失败进死信队列，可按 ticket_no 重放；④ 不共享数据库、不建 CI 主数据。
 * ============================================================================= */
'use strict';

const CI_KEYS = ['itsm_ci_id', 'ci_id', 'ciId', 'configuration_item', 'ci_no'];

function normalize(event) {
  const out = {};
  Object.keys(event || {}).forEach(function (k) { if (CI_KEYS.indexOf(k) < 0) out[k] = event[k]; });
  const dropped = CI_KEYS.filter(function (k) { return event && event[k] !== undefined && event[k] !== null; });
  return {
    event: out,
    ciMappingIgnored: dropped.length > 0,
    droppedFields: dropped,
    primaryKey: 'asset_code'
  };
}

/** 查询资产给 ITSM：只按 asset_code，返回只读字段，绝不含 CI ID */
async function queryAsset(store, assetCode) {
  const rows = await store.query(
    'SELECT asset_code, sn, status, location_path, custodian_id, warranty_end FROM v_asset WHERE asset_code=$1', [assetCode]);
  return rows.length ? rows[0] : null;
}

/** 入站事件 → 领域层 /api/integrations/itsm/events；失败写死信 */
async function accept(store, event, deliver) {
  const norm = normalize(event);
  if (!norm.event.asset_code) {
    await store.run('INSERT INTO dead_letter (channel,event_id,payload,error) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
      ['ITSM', String(norm.event.event_id || 'NO_EVENT_ID'), JSON.stringify(norm.event), 'MISSING_ASSET_CODE']);
    return { status: 422, data: { error: true, message: '缺少 asset_code（ITSM 无 CI 库，不能用 CI ID 定位资产）' } };
  }
  try {
    const out = await deliver('POST', '/api/integrations/itsm/events', norm.event);
    return { status: out.status, data: Object.assign({}, out.data, { ciMappingIgnored: norm.ciMappingIgnored, droppedFields: norm.droppedFields, primaryKey: 'asset_code' }) };
  } catch (e) {
    await store.run('INSERT INTO dead_letter (channel,event_id,payload,error) VALUES ($1,$2,$3,$4) ON CONFLICT (channel,event_id) DO UPDATE SET attempts=dead_letter.attempts+1, error=EXCLUDED.error',
      ['ITSM', String(norm.event.event_id), JSON.stringify(norm.event), e.message]);
    return { status: 503, data: { error: true, message: '投递失败，已进死信队列：' + e.message } };
  }
}

module.exports = { CI_KEYS, normalize, queryAsset, accept };
