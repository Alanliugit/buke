-- ============================================================
--  补课管理系统 · Cloudflare D1 数据库结构
--  执行方式（远程）: wrangler d1 execute buke_db --remote --file=./schema.sql
--  执行方式（本地）: wrangler d1 execute buke_db --local  --file=./schema.sql
-- ============================================================

-- 账号表：admin 可读写，viewer 只读
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'viewer',   -- admin | viewer
  password_hash TEXT NOT NULL,
  created_at    TEXT NOT NULL
);

-- 登录令牌（浏览器 localStorage 里保存的 token）
CREATE TABLE IF NOT EXISTS auth_tokens (
  token      TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- 分享给老师的只读链接令牌（不能用来看不到的东西，只能读）
CREATE TABLE IF NOT EXISTS share_tokens (
  token      TEXT PRIMARY KEY,
  label      TEXT NOT NULL,
  created_by INTEGER,
  revoked    INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_seen  TEXT
);

-- 缴费记录：一次缴费 = 一个新的课时周期
CREATE TABLE IF NOT EXISTS payments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  paid_at     TEXT NOT NULL,                -- YYYY-MM-DD 缴费日期
  start_at    TEXT,                         -- YYYY-MM-DD 开始补课日期（课表从这一天开始排；空则同缴费日）
  amount      REAL NOT NULL DEFAULT 0,      -- 缴费金额（元）
  total_hours REAL NOT NULL DEFAULT 32,     -- 本周期总课时（小时），默认 32
  study_counts INTEGER NOT NULL DEFAULT 0,  -- 周一自习是否计入课时：0 不计入（默认） / 1 计入
  note        TEXT,
  created_at  TEXT NOT NULL
);

-- 课表：每一节课一行
CREATE TABLE IF NOT EXISTS lessons (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  payment_id      INTEGER NOT NULL,
  date            TEXT NOT NULL,                   -- YYYY-MM-DD
  slot            TEXT NOT NULL DEFAULT 'EVE',     -- AM 上午 | NOON 中午 | PM 下午 | EVE 晚上
  planned_minutes INTEGER NOT NULL,                -- 计划时长（分钟）：工作日 60 / 周末 120
  kind            TEXT NOT NULL DEFAULT 'class',   -- class 正常课 | study 周一自习
  counts          INTEGER NOT NULL DEFAULT 1,      -- 1 计入课时 / 0 只登记不计课时（周一自习默认）
  actual_minutes  INTEGER,                         -- 实际上课时长（分钟），确认后写入
  status          TEXT NOT NULL DEFAULT 'pending', -- pending 待上 | done 已完成 | leave 请假
  comment         TEXT,                            -- 老师评语
  is_makeup       INTEGER NOT NULL DEFAULT 0,      -- 1 = 系统自动补的课
  makeup_for      INTEGER,                         -- 补的是哪一节（lesson.id）
  manual          INTEGER NOT NULL DEFAULT 0,      -- 1 = 手动添加的课
  updated_at      TEXT,
  created_at      TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_lessons_payment ON lessons (payment_id, date);
CREATE INDEX IF NOT EXISTS idx_lessons_date    ON lessons (date);
CREATE INDEX IF NOT EXISTS idx_tokens_user     ON auth_tokens (user_id);

-- ------------------------------------------------------------
--  初始管理员：admin / admin123 （登录后请立刻改密码）
-- ------------------------------------------------------------
INSERT OR IGNORE INTO users (username, name, role, password_hash, created_at)
VALUES (
  'admin',
  '家长',
  'admin',
  'pbkdf2$100000$7e50154c68c4ab2b73fe9319a20f9800$565ab0aecac914ddbe7719ed99493347e214b950836e5fe2248529a5767fb523',
  '2026-01-01T00:00:00.000Z'
);