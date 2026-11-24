/* =============================================================================
 * PostgreSQL 仓储层 · Unit of Work（I1）
 *
 * 核心设计（避免重写业务规则）：
 *   1) load()  把 SQL 行还原成与原型完全同构的 db 对象；
 *   2) 直接调用未经修改的 AssetAPI.handle(db, ...) 纯函数；
 *   3) commitDiff() 只把「变化的行」写回 SQL，整个过程在一个事务里。
 *   领域层 core.js / api.js 零改动，状态机、写入白名单、盘点两道闸门全部沿用。
 *
 * 驱动：
 *   - 默认 PGlite（WASM PostgreSQL 16，本机零服务可跑，真实 PG 方言/事务/部分索引）
 *   - DATABASE_URL 存在时用 pg 连真实 PostgreSQL（同一份 DDL 与 SQL）
 * ============================================================================= */
'use strict';
const fs = require('fs');
const path = require('path');
const Core = require('../../public/core.js');
const { TABLES, SINGLETONS, rowPk } = require('./tablemap.js');

const ENG = path.resolve(__dirname, '..');
const SCHEMA = fs.readFileSync(path.join(ENG, 'db/schema.sql'), 'utf8');
const VIEWS = fs.readFileSync(path.join(ENG, 'db/views.sql'), 'utf8');

class OptimisticLockError extends Error {
  constructor(pk) { super('OPTIMISTIC_LOCK_CONFLICT: ' + pk); this.code = 'OPTIMISTIC_LOCK'; this.pk = pk; }
}
class AppendOnlyViolation extends Error {
  constructor(t, pk) { super('APPEND_ONLY_VIOLATION: ' + t + '/' + pk); this.code = 'APPEND_ONLY'; }
}

/* ---------------- 驱动适配 ---------------- */
async function createDriver(opts) {
  const url = opts.url || process.env.DATABASE_URL;
  if (url) {
    const { Pool } = require('pg');
    // 关键：把 search_path 放进连接启动参数。pg.Pool 每次 query 可能取到不同连接，
    // 仅靠 acquire() 里的 SET 无法覆盖 exec()/未 acquire 的 query()。
    // 缺了它，真实 PG 下 TRUNCATE "location" 会去 public 找表 → relation does not exist。
    const pool = new Pool({ connectionString: url, max: 4, options: '-c search_path=asset,public' });
    let client = null;
    const q = async (sql, params) => {
      const c = client || pool;
      const r = await c.query(sql, params || []);
      return { rows: r.rows || [], rowCount: r.rowCount || 0, fields: r.fields || [] };
    };
    return {
      kind: 'pg',
      // 必须复用 acquire() 拿到的 client：BEGIN / TRUNCATE / COMMIT 要在同一连接同一事务，
      // 且继承 acquire() 设置的 app.service 与 search_path。
      exec: async (sql) => { const c = client || pool; await c.query(sql); },
      query: q,
      acquire: async () => { client = await pool.connect(); await client.query('SET search_path TO asset, public'); },
      release: async () => { if (client) { client.release(); client = null; } },
      close: async () => { await pool.end(); }
    };
  }
  const { PGlite } = require('@electric-sql/pglite');
  // 默认内存模式：DDL 2.4s / 启动 11s；磁盘模式 WASM FS 需数分钟，仅显式 PG_DATA_DIR 时启用
  const dir = opts.dir || process.env.PG_DATA_DIR || null;
  if (dir && !fs.existsSync(path.dirname(dir))) fs.mkdirSync(path.dirname(dir), { recursive: true });
  const pg = dir ? new PGlite(dir) : new PGlite();
  await pg.waitReady;
  return {
    kind: 'pglite',
    exec: async (sql) => { await pg.exec(sql); },
    query: async (sql, params) => {
      const r = await pg.query(sql, params || []);
      return { rows: r.rows || [], rowCount: r.affectedRows != null ? r.affectedRows : (r.rows || []).length, fields: r.fields || [] };
    },
    acquire: async () => { await pg.exec('SET search_path TO asset, public'); },
    release: async () => {},
    close: async () => { await pg.close(); }
  };
}

/* ---------------- 简单互斥锁：PGlite 单连接必须串行化事务 ---------------- */
class Mutex {
  constructor() { this.tail = Promise.resolve(); }
  run(fn) {
    const p = this.tail.then(fn, fn);
    this.tail = p.catch(() => {});
    return p;
  }
}

/* ---------------- 工具 ---------------- */
function json(row) { return typeof row === 'string' ? JSON.parse(row) : (row && row.payload !== undefined ? (typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload) : row); }
function readTimeValue(row) {
  const t = row && row.read_time;
  const d = t ? new Date(t) : new Date();
  const y = d.getUTCFullYear();
  if (isNaN(d.getTime()) || y < 2025 || y >= 2029) return new Date(Date.UTC(2028, 11, 15)).toISOString();
  return d.toISOString();
}
function capture(db) {
  const cap = { rows: {}, singles: {} };
  for (const key of Object.keys(TABLES)) {
    const m = Object.create(null), def = TABLES[key];
    (db[key] || []).forEach(function (row) { m[rowPk(row, def)] = JSON.stringify(row); });
    cap.rows[key] = m;
  }
  for (const key of Object.keys(SINGLETONS)) cap.singles[key] = JSON.stringify(db[key] || {});
  return cap;
}

class Store {
  constructor(driver) { this.driver = driver; this.mutex = new Mutex(); this.ready = false; }

  static async create(opts) {
    const s = new Store(await createDriver(opts || {}));
    await s.init();
    return s;
  }
  async init() {
    const d = this.driver;
    await d.exec('CREATE SCHEMA IF NOT EXISTS asset; SET search_path TO asset, public;');
    // 建 48 个月分区 + 触发器在首次启动约需数分钟；已存在则只刷新视图定义
    const built = await d.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='asset'");
    this.schemaCreated = built.rows[0].n < 30;
    if (this.schemaCreated) await d.exec(SCHEMA);
    await d.exec(VIEWS);
    this.ready = true;
  }
  async query(sql, params) { return (await this.driver.query(sql, params || [])).rows; }
  async run(sql, params) { return (await this.driver.query(sql, params || [])).rowCount; }
  async exec(sql) { return this.driver.exec(sql); }

  /** 把 SQL 还原为领域层同构 db 对象 */
  async load() {
    const db = { meta: {}, settings: {} };
    for (const key of Object.keys(TABLES)) {
      const def = TABLES[key];
      const rows = await this.query('SELECT payload FROM "' + def.table + '"');
      db[key] = rows.map(json);
    }
    for (const key of Object.keys(SINGLETONS)) {
      const rows = await this.query('SELECT payload FROM system_state WHERE key = $1', [SINGLETONS[key]]);
      db[key] = rows.length ? json(rows[0]) : {};
    }
    return Core.ensureSchema(db);
  }

  /** 覆盖式初始化（种子数据 / 重置）：整库重写，仅在 --reset 或 ETL 时调用 */
  async replaceAll(db) {
    await this.driver.acquire();
    try {
      await this.exec('BEGIN');
      await this.exec("SELECT set_config('app.service','state-machine',true)");
      // TRUNCATE 而非 DELETE：只追加表的行级触发器不应阻止「整库重置」这一运维动作
      // 只清空业务实体；app_user / device_registry / POC / 日志等工程辅助表是配置，不随数据重置清除
      const names = Object.keys(TABLES).map(k => '"' + TABLES[k].table + '"').concat(['system_state']);
      await this.exec('TRUNCATE TABLE ' + names.join(', ') + ' RESTART IDENTITY CASCADE');
      const cap = { rows: {}, singles: {} };
      for (const key of Object.keys(TABLES)) cap.rows[key] = {};
      for (const key of Object.keys(SINGLETONS)) cap.singles[key] = '';
      await this.commitDiff(cap, db);
      await this.exec('COMMIT');
    } catch (e) {
      await this.exec('ROLLBACK');
      throw e;
    } finally { await this.driver.release(); }
  }

  /** 把 diff 写回 SQL（必须在事务内、且已 SET LOCAL app.service） */
  async commitDiff(cap, db) {
    for (const key of Object.keys(TABLES)) {
      const def = TABLES[key], table = '"' + def.table + '"';
      const before = cap.rows[key] || {};
      const now = Object.create(null);
      (db[key] || []).forEach(function (row) { now[rowPk(row, def)] = row; });

      // 删除（只追加表禁止）
      for (const pk of Object.keys(before)) {
        if (!(pk in now)) {
          if (def.appendOnly) throw new AppendOnlyViolation(def.table, pk);
          await this.run('DELETE FROM ' + table + ' WHERE pk = $1', [pk]);
        }
      }
      // 新增 / 修改（新增行批量插入，避免 2000 行逐条 SQL）
      const inserts = [];
      for (const pk of Object.keys(now)) {
        const row = now[pk], payload = JSON.stringify(row);
        if (before[pk] === payload) continue;
        const existed = pk in before;
        if (!existed) {
          inserts.push(def.readTime ? { pk: pk, payload: row, read_time: readTimeValue(row) } : { pk: pk, payload: row });
          continue;
        }
        if (def.appendOnly) throw new AppendOnlyViolation(def.table, pk);
        if (def.optimistic) {
          const oldVersion = Number((JSON.parse(before[pk]) || {}).version || 0);
          const n = await this.run('UPDATE ' + table + ' SET payload=$1::jsonb WHERE pk=$2 AND (payload->>\'version\')::int = $3',
            [payload, pk, oldVersion]);
          if (n === 0) {
            const still = await this.query('SELECT pk FROM ' + table + ' WHERE pk=$1', [pk]);
            if (still.length) throw new OptimisticLockError(pk);
            await this.run('INSERT INTO ' + table + ' (pk,payload) VALUES ($1,$2::jsonb)', [pk, payload]);
          }
        } else {
          await this.run('UPDATE ' + table + ' SET payload=$1::jsonb WHERE pk=$2', [payload, pk]);
        }
      }
      for (let i = 0; i < inserts.length; i += 500) {
        const batch = JSON.stringify(inserts.slice(i, i + 500));
        if (def.readTime) {
          await this.run('INSERT INTO ' + table + ' (pk,payload,read_time) ' +
            "SELECT x->>'pk', x->'payload', (x->>'read_time')::timestamptz FROM jsonb_array_elements($1::jsonb) x ON CONFLICT DO NOTHING", [batch]);
        } else {
          await this.run('INSERT INTO ' + table + ' (pk,payload) ' +
            "SELECT x->>'pk', x->'payload' FROM jsonb_array_elements($1::jsonb) x ON CONFLICT (pk) DO NOTHING", [batch]);
        }
      }
    }
    // 单例对象
    for (const key of Object.keys(SINGLETONS)) {
      const payload = JSON.stringify(db[key] || {});
      if (cap.singles[key] === payload) continue;
      await this.run('INSERT INTO system_state (key,payload) VALUES ($1,$2::jsonb) ON CONFLICT (key) DO UPDATE SET payload=EXCLUDED.payload, updated_at=now()',
        [SINGLETONS[key], payload]);
    }
  }

  /**
   * 事务边界：一次 HTTP 写请求 = 一个事务。
   * fn(ctx) 返回 { out }；业务 4xx 用 BusinessRollback 抛出以便回滚但保留响应。
   */
  async transaction(fn) {
    return this.mutex.run(async () => {
      await this.driver.acquire();
      try {
        await this.exec('BEGIN');
        await this.exec("SELECT set_config('app.service','state-machine',true)");
        const ctx = {
          load: () => this.load(),
          capture: capture,
          commitDiff: (cap, db) => this.commitDiff(cap, db),
          query: (sql, p) => this.query(sql, p),
          run: (sql, p) => this.run(sql, p)
        };
        let result;
        try { result = await fn(ctx); }
        catch (e) {
          await this.exec('ROLLBACK');
          if (e && e.businessOut) return e.businessOut;
          throw e;
        }
        await this.exec('COMMIT');
        return result;
      } finally { await this.driver.release(); }
    });
  }

  /** 只读加载（GET 请求，不写 diff） */
  async read(fn) {
    return this.mutex.run(async () => fn({
      load: () => this.load(), query: (s, p) => this.query(s, p), run: (s, p) => this.run(s, p),
      capture: capture, commitDiff: async () => { /* GET 只读，禁止回写 */ }
    }));
  }

  async close() { await this.driver.close(); }
}

function businessRollback(out) { const e = new Error('business rollback'); e.businessOut = out; return e; }

module.exports = { Store, capture, rowPk, OptimisticLockError, AppendOnlyViolation, businessRollback };

/* CLI：node store.js --init [--disk]  → 在本机 PGlite 上真实执行 DDL + 视图 */
if (require.main === module) {
  (async () => {
    const useDisk = process.argv.indexOf('--disk') >= 0;
    const s = await Store.create(useDisk ? { dir: path.join(ENG, 'data/pgdata') } : {});
    const r = await s.query("SELECT count(*)::int AS tables FROM pg_tables WHERE schemaname='asset'");
    const v = await s.query("SELECT count(*)::int AS views FROM pg_views WHERE schemaname='asset'");
    console.log('[schema] driver=' + s.driver.kind + ' tables=' + r[0].tables + ' views=' + v[0].views);
    const seed = Core.seed();
    await s.replaceAll(seed);
    const db = await s.load();
    console.log('[seed] assets=' + db.assets.length + ' locations=' + db.locations.length + ' mappings=' + db.mappings.length + ' readLogs=' + db.readLogs.length);
    await s.close();
  })().catch(e => { console.error('[store-init FAILED] ' + e.stack); process.exit(1); });
}
