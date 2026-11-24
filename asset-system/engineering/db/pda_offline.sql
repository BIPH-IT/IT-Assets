-- =============================================================================
-- PDA 端 SQLite 离线库（I2）· 2 台 PDA 各自本地库，Android/Flutter 端执行
-- 约定：离线 >= 7 天；服务端返回 receipts 之后才清 upload_queue / read_event；
--       照片走独立通道，不阻塞识读数据；设备时钟偏差 > 5 分钟拒绝作业。
-- =============================================================================
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS sync_state (
  k   TEXT PRIMARY KEY,
  v   TEXT NOT NULL
);
INSERT OR REPLACE INTO sync_state(k,v) VALUES
  ('device_clock_offset_ms','0'),
  ('server_time_checked_at',''),
  ('last_package_id',''),
  ('schema_version','1');

-- 下发的任务包（服务端 checksum 校验通过才可写入）
CREATE TABLE IF NOT EXISTS task_package (
  package_id      TEXT PRIMARY KEY,
  task_no         TEXT NOT NULL,
  checksum        TEXT NOT NULL,
  window_start    TEXT,
  window_end      TEXT,
  debounce_ms     INTEGER NOT NULL DEFAULT 3000,
  snapshot_version TEXT NOT NULL,
  downloaded_at   TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'READY'  -- READY / COUNTING / UPLOADED
);

CREATE TABLE IF NOT EXISTS task_item (
  package_id   TEXT NOT NULL,
  asset_code   TEXT NOT NULL,
  epc          TEXT NOT NULL,
  qr_code      TEXT,
  expected_location_id INTEGER,
  PRIMARY KEY (package_id, asset_code),
  FOREIGN KEY (package_id) REFERENCES task_package(package_id)
);

-- 原始识读事件：只追加，回传成功前不得删除
CREATE TABLE IF NOT EXISTS read_event (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  package_id  TEXT NOT NULL,
  task_no     TEXT NOT NULL,
  epc         TEXT NOT NULL,
  read_time   TEXT NOT NULL,          -- ISO8601，秒级幂等键组成部分
  rssi        INTEGER,
  device_id   TEXT NOT NULL,
  location_id INTEGER,
  idem_key    TEXT NOT NULL UNIQUE,  -- deviceId | epc | readTime(秒) | taskNo
  uploaded    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_read_event_uploaded ON read_event(uploaded, task_no);

-- 现场标记（未找到 / 标签损坏 / 待查）
CREATE TABLE IF NOT EXISTS count_mark (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  task_no    TEXT NOT NULL,
  asset_code TEXT NOT NULL,
  mark_type  TEXT NOT NULL,
  remark     TEXT,
  uploaded   INTEGER NOT NULL DEFAULT 0
);

-- 回传队列：收到 receipts 后才 DELETE
CREATE TABLE IF NOT EXISTS upload_queue (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  task_no     TEXT NOT NULL,
  body_json   TEXT NOT NULL,
  checksum    TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  attempts    INTEGER NOT NULL DEFAULT 0,
  last_error  TEXT
);

-- 照片独立通道：本地路径，压缩后上传；失败不影响识读数据
CREATE TABLE IF NOT EXISTS photo_queue (
  photo_id   TEXT PRIMARY KEY,
  task_no    TEXT NOT NULL,
  asset_code TEXT,
  path       TEXT NOT NULL,
  bytes      INTEGER,
  uploaded   INTEGER NOT NULL DEFAULT 0
);

-- 服务端回执：按 idem_key 落库，PDA 据此清除本地记录
CREATE TABLE IF NOT EXISTS receipt (
  idem_key    TEXT PRIMARY KEY,
  receipt_id  TEXT NOT NULL,
  accepted_at TEXT NOT NULL
);
