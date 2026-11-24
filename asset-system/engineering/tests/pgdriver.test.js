/* =============================================================================
 * pg 驱动连接一致性回归测试
 *
 * 背景：真实 PG 容器启动时报 relation "location" does not exist。
 * 根因：exec() 固定走 pool.query()，绕过 acquire() 建立的带 search_path 的 client，
 *       且 BEGIN / TRUNCATE / COMMIT 可能落在不同连接上（事务原子性也丢失）。
 * 本测试用 mock pg.Pool 精确锁定这两个行为，无需真实 PostgreSQL 即可回归。
 * ============================================================================= */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const calls = { poolCfg: null, poolQueries: [], clientQueries: [], released: false };
const fakeClient = {
  query: async (sql) => { calls.clientQueries.push(sql); return { rows: [], rowCount: 0 }; },
  release: () => { calls.released = true; }
};
class FakePool {
  constructor(cfg) { calls.poolCfg = cfg; }
  query(sql) {
    calls.poolQueries.push(sql);
    // Store.init() 会查 pg_tables 决定是否自建 schema；让 mock 报告表已齐备
    return Promise.resolve(/pg_tables/.test(sql) ? { rows: [{ n: 50 }], rowCount: 1 } : { rows: [], rowCount: 0 });
  }
  connect() { return Promise.resolve(fakeClient); }
  end() { return Promise.resolve(); }
}

// 在 require store.js 之前替换 pg 模块（本测试文件独立进程，不影响其他测试）
const pgPath = require.resolve('pg');
require.cache[pgPath] = { id: pgPath, filename: pgPath, loaded: true, exports: { Pool: FakePool } };

const { Store } = require('../src/store.js');

test('UC-54 pg.Pool 启动参数带 search_path=asset,public', async () => {
  const s = await Store.create({ url: 'postgres://fake/assetdb' });
  assert.ok(calls.poolCfg, 'Pool 应被构造');
  assert.match(calls.poolCfg.options, /search_path=asset,public/);
  await s.close();
});

test('UC-55 exec 复用 acquire 的连接：BEGIN/TRUNCATE/COMMIT 同一 client', async () => {
  const s = await Store.create({ url: 'postgres://fake/assetdb' });
  const before = calls.clientQueries.length;
  await s.driver.acquire();
  await s.exec('BEGIN');
  await s.exec('TRUNCATE TABLE "location"');
  await s.exec('COMMIT');
  await s.driver.release();

  const mine = calls.clientQueries.slice(before);
  assert.ok(mine.includes('BEGIN'), 'BEGIN 必须走 acquire 的 client');
  assert.ok(mine.some(q => q.indexOf('"location"') >= 0), 'TRUNCATE 必须走 acquire 的 client');
  assert.ok(mine.includes('COMMIT'), 'COMMIT 必须走 acquire 的 client');
  assert.equal(calls.released, true, 'release 必须归还 client');
  assert.equal(calls.poolQueries.filter(q => q === 'BEGIN' || q === 'COMMIT').length, 0,
    'BEGIN/COMMIT 不得走 pool，否则事务跨连接、search_path 丢失');
  await s.close();
});
