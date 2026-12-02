-- Settings (auto-send switch, Gmail connection, encrypted refresh token, ...)
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- One row per incoming email (from Gmail or from the built-in samples).
CREATE TABLE IF NOT EXISTS emails (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  source            TEXT NOT NULL,              -- 'gmail' or 'sample'
  gmail_message_id  TEXT UNIQUE,                -- UNIQUE = the same Gmail message is never processed twice
  gmail_thread_id   TEXT,
  rfc_message_id    TEXT,                       -- the Message-ID header, used for In-Reply-To
  references_header TEXT,
  from_name         TEXT,
  from_address      TEXT,
  to_addresses      TEXT,
  cc_addresses      TEXT,
  subject           TEXT,
  body              TEXT,                       -- full plain-text body (deleted after RETENTION_DAYS)
  question          TEXT,                       -- new text only, quoted history removed
  received_at       TEXT,
  status            TEXT NOT NULL,              -- received | classified | drafted | needs_review | skipped | sending | replied | error
  topic             TEXT,                       -- on_topic | off_topic
  answer_kind       TEXT,                       -- answer | not_found | off_topic
  skip_reason       TEXT,
  review_reason     TEXT,
  draft             TEXT,
  sources_json      TEXT,
  classifier_note   TEXT,
  replied_at        TEXT,
  reply_mode        TEXT,                       -- manual | auto | simulated
  sent_message_id   TEXT,
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_emails_thread ON emails (gmail_thread_id);
CREATE INDEX IF NOT EXISTS idx_emails_status ON emails (status);

-- Audit trail: received, classified, drafted, skipped, replied, errors.
CREATE TABLE IF NOT EXISTS email_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  email_id   INTEGER NOT NULL,
  event      TEXT NOT NULL,
  detail     TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_events_email ON email_events (email_id);

-- Knowledge base source documents.
CREATE TABLE IF NOT EXISTS documents (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  title        TEXT NOT NULL,
  url          TEXT,
  published_at TEXT,                            -- publication or "last updated" date, if known
  source_type  TEXT NOT NULL DEFAULT 'manual',  -- manual | sample | wikipedia
  license      TEXT,
  text         TEXT NOT NULL,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Chunks of each document with their embedding (Float32 vector stored as base64).
CREATE TABLE IF NOT EXISTS chunks (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id     INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  idx             INTEGER NOT NULL,
  text            TEXT NOT NULL,
  embedding       TEXT,
  embedding_model TEXT
);
CREATE INDEX IF NOT EXISTS idx_chunks_doc ON chunks (document_id);

-- One-time "state" values that protect the Google OAuth redirect.
CREATE TABLE IF NOT EXISTS oauth_states (
  state      TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
