-- Cross-episode index for the background engine. Per-episode truth (jobs, cue
-- revisions, translations) lives in each EpisodeEngine Durable Object; this
-- table is the outbox target used for cron recovery, admin views and costs.
CREATE TABLE IF NOT EXISTS episodes (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT,
  duration_sec REAL,
  caption_status TEXT,
  caption_detail TEXT,
  translation_status TEXT,
  translated INTEGER DEFAULT 0,
  total INTEGER DEFAULT 0,
  coverage_ratio REAL DEFAULT 0,
  rev TEXT,
  source TEXT,
  cancelled INTEGER NOT NULL DEFAULT 0,
  apify_usd REAL DEFAULT 0,
  ai_usd REAL DEFAULT 0,
  ai_in INTEGER DEFAULT 0,
  ai_out INTEGER DEFAULT 0,
  ai_requests INTEGER DEFAULT 0,
  asr_sec REAL DEFAULT 0,
  first_captions_at INTEGER,
  translation_done_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS episodes_recovery ON episodes (cancelled, heartbeat_at);

CREATE TABLE IF NOT EXISTS cost_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  episode_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  provider TEXT NOT NULL,
  amount REAL NOT NULL,
  unit TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS cost_ledger_episode ON cost_ledger (episode_id);
