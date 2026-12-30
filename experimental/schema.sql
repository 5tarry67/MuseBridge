-- One QQ application, one whitelisted owner, one dedicated Muse side chat.
PRAGMA journal_mode=WAL;
PRAGMA synchronous=FULL;
PRAGMA busy_timeout=5000;
PRAGMA foreign_keys=ON;

CREATE TABLE IF NOT EXISTS inbox (
  n INTEGER PRIMARY KEY AUTOINCREMENT,
  msg_id TEXT NOT NULL UNIQUE,
  source_ms INTEGER NOT NULL,
  received_ms INTEGER NOT NULL,
  payload_ref TEXT NOT NULL,
  batch_id TEXT REFERENCES batch(id)
) STRICT;
CREATE INDEX IF NOT EXISTS pending ON inbox(n) WHERE batch_id IS NULL;

CREATE TABLE IF NOT EXISTS batch (
  id TEXT PRIMARY KEY,
  session TEXT NOT NULL,
  anchor TEXT NOT NULL UNIQUE REFERENCES inbox(msg_id),
  state TEXT NOT NULL CHECK(state IN
    ('claimed','submitting','waiting','ready','sending','unknown','done','dead')),
  lease TEXT NOT NULL,
  until_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  muse_user_id TEXT,
  answer_ref TEXT,
  reason TEXT,
  UNIQUE(id,anchor)
) STRICT;
-- One writer for the dedicated session. An ambiguous send blocks new claims.
CREATE UNIQUE INDEX IF NOT EXISTS one_active ON batch((1)) WHERE state NOT IN ('done','dead');
CREATE TRIGGER IF NOT EXISTS immutable_batch BEFORE UPDATE OF batch_id ON inbox
WHEN OLD.batch_id IS NOT NULL AND NEW.batch_id IS NOT OLD.batch_id
BEGIN SELECT RAISE(ABORT,'frozen batch'); END;

CREATE TABLE IF NOT EXISTS outbox (
  batch_id TEXT NOT NULL,
  anchor TEXT NOT NULL,
  msg_seq INTEGER NOT NULL CHECK(msg_seq BETWEEN 1 AND 4),
  frame INTEGER NOT NULL DEFAULT 0 CHECK(frame>=0),
  kind TEXT NOT NULL CHECK(kind IN ('typing','text','stream')),
  is_final INTEGER NOT NULL CHECK(is_final IN (0,1)),
  payload_ref TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('sending','acked','unknown','rejected')),
  remote_id TEXT,
  updated_ms INTEGER NOT NULL,
  PRIMARY KEY(anchor,msg_seq,frame),
  FOREIGN KEY(batch_id,anchor) REFERENCES batch(id,anchor),
  CHECK((kind='typing' AND msg_seq=1 AND frame=0 AND is_final=0)
     OR (kind='text' AND msg_seq>1 AND frame=0)
     OR (kind='stream' AND msg_seq=2))
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS one_body_inflight ON outbox(batch_id)
 WHERE state='sending' AND kind<>'typing';
CREATE VIEW IF NOT EXISTS queue_status AS
 SELECT i.n,i.msg_id,i.batch_id,coalesce(b.state,'pending') AS state,i.received_ms
 FROM inbox i LEFT JOIN batch b ON i.batch_id=b.id;
