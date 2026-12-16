// companion.db's schema as SQL migrations, run in order by Drizzle's migrator at start. 0000 is the baseline: the
// tables the Python companion made, so an existing database is taken as it is and a new one gets the same.
import type { MigrationsJournal } from 'drizzle-orm/migrator';

const BASELINE = `
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, at FLOAT NOT NULL, kind TEXT, title TEXT, task TEXT, "to" TEXT,
  detail TEXT, ok BOOLEAN DEFAULT '1' NOT NULL);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS events_at ON events (at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS events_kind ON events (kind, at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT '',
  requester TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT '', waiting TEXT NOT NULL DEFAULT '',
  outcome TEXT NOT NULL DEFAULT '', started TEXT NOT NULL DEFAULT '', ended TEXT NOT NULL DEFAULT '',
  thread TEXT NOT NULL DEFAULT '', slack TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT '', updated FLOAT,
  resumes_at TEXT NOT NULL DEFAULT '', started_by TEXT NOT NULL DEFAULT '', via TEXT NOT NULL DEFAULT '',
  approved_by TEXT NOT NULL DEFAULT '', party TEXT NOT NULL DEFAULT '', phase TEXT NOT NULL DEFAULT '',
  case_link TEXT NOT NULL DEFAULT '', project TEXT NOT NULL DEFAULT '', route_by TEXT NOT NULL DEFAULT '',
  route_why TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '', copied TEXT NOT NULL DEFAULT '',
  clearing TEXT NOT NULL DEFAULT '');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS tasks_started ON tasks (started);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS thread (id TEXT PRIMARY KEY, task TEXT NOT NULL, at FLOAT NOT NULL, data JSON NOT NULL,
  updated FLOAT);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS thread_task ON thread (task, at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, task TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL,
  state TEXT NOT NULL, at FLOAT NOT NULL, data JSON NOT NULL, updated FLOAT);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS items_task ON items (task, seq);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS decisions (id TEXT PRIMARY KEY, kind TEXT NOT NULL, state TEXT NOT NULL, at FLOAT NOT NULL,
  data JSON NOT NULL);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS channels (app TEXT PRIMARY KEY, state TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '',
  since FLOAT NOT NULL, link TEXT NOT NULL DEFAULT '', updated FLOAT, features JSON);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS polls (id TEXT PRIMARY KEY, task TEXT NOT NULL, open BOOLEAN NOT NULL, closes FLOAT,
  data JSON NOT NULL, updated FLOAT);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS pulls (id TEXT PRIMARY KEY, repo TEXT NOT NULL, number INTEGER NOT NULL, updated TEXT NOT NULL,
  data JSON NOT NULL);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS store (key VARCHAR PRIMARY KEY, value JSON NOT NULL, updated FLOAT);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, at FLOAT NOT NULL);
`;

// v2: one tasks table (the hub's card columns and the companion's record of the task, which the store's task:* rows
// held), its ledger, review and decisions in tables of their own with foreign keys, the settings, times in ms. The old
// tables are renamed *_v1: the fold (fold.ts) moves their rows over and drops them once it read the new ones back.
const V2 = `
ALTER TABLE tasks RENAME TO tasks_v1;
--> statement-breakpoint
DROP INDEX IF EXISTS tasks_started;
--> statement-breakpoint
ALTER TABLE decisions RENAME TO decisions_v1;
--> statement-breakpoint
ALTER TABLE items RENAME TO items_v1;
--> statement-breakpoint
DROP INDEX IF EXISTS items_task;
--> statement-breakpoint
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'task' CHECK (kind IN ('task', 'errand', 'review')),
  title TEXT NOT NULL DEFAULT '',
  requester TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'working'
    CHECK (status IN ('working', 'waiting', 'paused', 'done', 'failed', 'stopped')),
  waiting TEXT NOT NULL DEFAULT '',
  outcome TEXT NOT NULL DEFAULT '',
  party TEXT NOT NULL DEFAULT 'owner' CHECK (party IN ('owner', 'colleague', 'errand')),
  phase TEXT NOT NULL DEFAULT '' CHECK (phase IN ('', 'working', 'waiting_owner', 'waiting_answer', 'paused',
    'answered', 'nothing_to_do', 'stopped', 'failed')),
  thread_id TEXT NOT NULL DEFAULT '',
  chat_link TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  case_link TEXT NOT NULL DEFAULT '',
  project TEXT NOT NULL DEFAULT '',
  route_by TEXT NOT NULL DEFAULT '' CHECK (route_by IN ('', 'repo', 'named', 'channel', 'thread', 'topic', 'default',
    'checkout', 'earlier')),
  route_why TEXT NOT NULL DEFAULT '',
  started_by TEXT NOT NULL DEFAULT '',
  via TEXT NOT NULL DEFAULT '',
  approved_by TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  copied_n INTEGER,
  copied_total INTEGER,
  clearing_n INTEGER,
  clearing_total INTEGER,
  resumes_at_ms INTEGER,
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  ended_ms INTEGER,
  record JSON
);
--> statement-breakpoint
CREATE INDEX tasks_created ON tasks (created_ms, id);
--> statement-breakpoint
CREATE INDEX tasks_party_phase ON tasks (party, phase, created_ms);
--> statement-breakpoint
CREATE INDEX tasks_kind_status ON tasks (kind, status);
--> statement-breakpoint
CREATE INDEX tasks_thread ON tasks (thread_id);
--> statement-breakpoint
CREATE TABLE ledger_items (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('in', 'final', 'message', 'edit', 'approval', 'credential', 'poll_change',
    'review')),
  state TEXT NOT NULL CHECK (state IN ('received', 'awaiting_owner', 'approved', 'sent', 'silent', 'applied',
    'refused', 'rejected', 'replaced', 'withdrawn', 'failed', 'dry_run', 'lost')),
  at_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  data JSON NOT NULL
);
--> statement-breakpoint
CREATE INDEX ledger_items_task ON ledger_items (task_id, seq);
--> statement-breakpoint
CREATE INDEX ledger_items_state ON ledger_items (state, task_id);
--> statement-breakpoint
CREATE TABLE decisions (
  id TEXT PRIMARY KEY,
  task_id TEXT REFERENCES tasks (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('approval', 'reply', 'post', 'edit', 'login', 'request', 'draft')),
  state TEXT NOT NULL CHECK (state IN ('waiting', 'deciding', 'approved', 'declined', 'stale', 'failed')),
  at_ms INTEGER NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  who TEXT NOT NULL DEFAULT '',
  yes TEXT NOT NULL DEFAULT '',
  no TEXT NOT NULL DEFAULT '',
  result TEXT NOT NULL DEFAULT '',
  change INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE INDEX decisions_state ON decisions (state, at_ms);
--> statement-breakpoint
CREATE TABLE reviews (
  task_id TEXT PRIMARY KEY REFERENCES tasks (id) ON DELETE CASCADE,
  review_id TEXT,
  repo TEXT,
  number INTEGER,
  url TEXT,
  head TEXT,
  installation INTEGER,
  rereview TEXT,
  author TEXT,
  title TEXT,
  asked_by JSON,
  published TEXT,
  summary TEXT,
  plan JSON,
  counts JSON,
  detail JSON
);
--> statement-breakpoint
CREATE TABLE settings (key TEXT PRIMARY KEY, value JSON NOT NULL, version INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL, by TEXT NOT NULL DEFAULT '');
`;

// v3: the JSON of tasks (their record), ledger_items (data) and thread (data) as columns of their own, and tasks.followed
// for a task the companion keeps a record of. columns.ts moves the rows over and drops the JSON columns once it read them
// back (COLUMNS_STEP).
const V3 = `
ALTER TABLE tasks ADD COLUMN followed INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "own_thread" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "own_title" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "route" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "channel" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "thread_ts" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "outbox" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "trigger_ts" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "line" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "start" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "burst_start" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "seen" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "step_from" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "asked" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "prs" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "workers_said" INTEGER;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "last_status" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "last_status_at" REAL;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "quiet_since" REAL;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "options" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "own_key" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "moved" INTEGER;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "audit" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "own_party" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "case" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "turn" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "own_phase" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "phases" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "items_rev" INTEGER;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "question" INTEGER;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "paused" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "retry" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "preview" INTEGER;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "seen_ts" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "latest" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "ended" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "closed" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "poll" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "queue" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "down_since" REAL;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "own_source" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "source_ch" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "source_im" INTEGER;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "source_thread" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "mirror" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "owner_dm" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "own_summary" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "headline" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "model" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "escalated" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "stop_cause" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "pause_closed" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "by" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "to" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "label" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "text" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "files" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "private" INTEGER;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "first" INTEGER;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "ts" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "card" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "ref" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "side" INTEGER;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "attachments" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "after" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "action" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "md" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "post" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "where" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "msgs" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "reply" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "details" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "question" INTEGER;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "poll" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "raw_to" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "change" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "note" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "history" TEXT;
--> statement-breakpoint
ALTER TABLE thread ADD COLUMN "ts" TEXT;
--> statement-breakpoint
ALTER TABLE thread ADD COLUMN "who" TEXT;
--> statement-breakpoint
ALTER TABLE thread ADD COLUMN "kind" TEXT;
--> statement-breakpoint
ALTER TABLE thread ADD COLUMN "avatar" TEXT;
--> statement-breakpoint
ALTER TABLE thread ADD COLUMN "app" TEXT;
--> statement-breakpoint
ALTER TABLE thread ADD COLUMN "where" TEXT;
--> statement-breakpoint
ALTER TABLE thread ADD COLUMN "text" TEXT;
--> statement-breakpoint
ALTER TABLE thread ADD COLUMN "files" TEXT;
--> statement-breakpoint
ALTER TABLE thread ADD COLUMN "state" TEXT;
--> statement-breakpoint
ALTER TABLE thread ADD COLUMN "link" TEXT;
--> statement-breakpoint
ALTER TABLE thread ADD COLUMN "side" TEXT;
--> statement-breakpoint
ALTER TABLE thread ADD COLUMN "markup" TEXT;

`;

// v4: the data of polls and pulls as columns of their own; columns.ts moves the rows over and drops `data` once it read
// them back (POLLS_PULLS_STEP).
const V4 = `
ALTER TABLE polls ADD COLUMN "closed" REAL;
--> statement-breakpoint
ALTER TABLE polls ADD COLUMN "question" TEXT;
--> statement-breakpoint
ALTER TABLE polls ADD COLUMN "channel" TEXT;
--> statement-breakpoint
ALTER TABLE polls ADD COLUMN "link" TEXT;
--> statement-breakpoint
ALTER TABLE polls ADD COLUMN "multiple" INTEGER;
--> statement-breakpoint
ALTER TABLE polls ADD COLUMN "options" TEXT;
--> statement-breakpoint
ALTER TABLE pulls ADD COLUMN "title" TEXT;
--> statement-breakpoint
ALTER TABLE pulls ADD COLUMN "url" TEXT;
--> statement-breakpoint
ALTER TABLE pulls ADD COLUMN "draft" INTEGER;
--> statement-breakpoint
ALTER TABLE pulls ADD COLUMN "author" TEXT;
--> statement-breakpoint
ALTER TABLE pulls ADD COLUMN "avatar" TEXT;
--> statement-breakpoint
ALTER TABLE pulls ADD COLUMN "labels" TEXT;
--> statement-breakpoint
ALTER TABLE pulls ADD COLUMN "additions" INTEGER;
--> statement-breakpoint
ALTER TABLE pulls ADD COLUMN "deletions" INTEGER;
--> statement-breakpoint
ALTER TABLE pulls ADD COLUMN "created" TEXT;
--> statement-breakpoint
ALTER TABLE pulls ADD COLUMN "head" TEXT;
--> statement-breakpoint
ALTER TABLE pulls ADD COLUMN "ci" TEXT;
--> statement-breakpoint
ALTER TABLE pulls ADD COLUMN "review" TEXT;
`;

// v5: every REAL seconds column becomes an integer ms one named for it; the old column goes once its values are in the new
// one (an index on it is made again on the new one). The *_ms columns the late-columns pass (store.ts) leaves to this.
const V5 = `
DROP INDEX IF EXISTS events_at;
--> statement-breakpoint
DROP INDEX IF EXISTS events_kind;
--> statement-breakpoint
ALTER TABLE events ADD COLUMN "at_ms" INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE events SET "at_ms" = CAST(ROUND("at" * 1000) AS INTEGER);
--> statement-breakpoint
ALTER TABLE events DROP COLUMN "at";
--> statement-breakpoint
CREATE INDEX events_at ON events (at_ms);
--> statement-breakpoint
CREATE INDEX events_kind ON events (kind, at_ms);
--> statement-breakpoint
ALTER TABLE channels ADD COLUMN "since_ms" INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE channels ADD COLUMN "updated_ms" INTEGER;
--> statement-breakpoint
UPDATE channels SET "since_ms" = CAST(ROUND("since" * 1000) AS INTEGER), "updated_ms" = CAST(ROUND("updated" * 1000) AS INTEGER);
--> statement-breakpoint
ALTER TABLE channels DROP COLUMN "since";
--> statement-breakpoint
ALTER TABLE channels DROP COLUMN "updated";
--> statement-breakpoint
ALTER TABLE store ADD COLUMN "updated_ms" INTEGER;
--> statement-breakpoint
UPDATE store SET "updated_ms" = CAST(ROUND("updated" * 1000) AS INTEGER);
--> statement-breakpoint
ALTER TABLE store DROP COLUMN "updated";
--> statement-breakpoint
ALTER TABLE meta ADD COLUMN "at_ms" INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE meta SET "at_ms" = CAST(ROUND("at" * 1000) AS INTEGER);
--> statement-breakpoint
ALTER TABLE meta DROP COLUMN "at";
--> statement-breakpoint
DROP INDEX IF EXISTS thread_task;
--> statement-breakpoint
ALTER TABLE thread ADD COLUMN "at_ms" INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE thread ADD COLUMN "updated_ms" INTEGER;
--> statement-breakpoint
UPDATE thread SET "at_ms" = CAST(ROUND("at" * 1000) AS INTEGER), "updated_ms" = CAST(ROUND("updated" * 1000) AS INTEGER);
--> statement-breakpoint
ALTER TABLE thread DROP COLUMN "at";
--> statement-breakpoint
ALTER TABLE thread DROP COLUMN "updated";
--> statement-breakpoint
CREATE INDEX thread_task ON thread (task, at_ms);
--> statement-breakpoint
ALTER TABLE polls ADD COLUMN "closes_ms" INTEGER;
--> statement-breakpoint
ALTER TABLE polls ADD COLUMN "updated_ms" INTEGER;
--> statement-breakpoint
ALTER TABLE polls ADD COLUMN "closed_ms" INTEGER;
--> statement-breakpoint
UPDATE polls SET "closes_ms" = CAST(ROUND("closes" * 1000) AS INTEGER), "updated_ms" = CAST(ROUND("updated" * 1000) AS INTEGER), "closed_ms" = CAST(ROUND("closed" * 1000) AS INTEGER);
--> statement-breakpoint
ALTER TABLE polls DROP COLUMN "closes";
--> statement-breakpoint
ALTER TABLE polls DROP COLUMN "updated";
--> statement-breakpoint
ALTER TABLE polls DROP COLUMN "closed";
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "last_status_ms" INTEGER;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "quiet_since_ms" INTEGER;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "down_since_ms" INTEGER;
--> statement-breakpoint
UPDATE tasks SET "last_status_ms" = CAST(ROUND("last_status_at" * 1000) AS INTEGER), "quiet_since_ms" = CAST(ROUND("quiet_since" * 1000) AS INTEGER), "down_since_ms" = CAST(ROUND("down_since" * 1000) AS INTEGER);
--> statement-breakpoint
ALTER TABLE tasks DROP COLUMN "last_status_at";
--> statement-breakpoint
ALTER TABLE tasks DROP COLUMN "quiet_since";
--> statement-breakpoint
ALTER TABLE tasks DROP COLUMN "down_since";
`;

// v6: one column per fact in tasks (the record's own_* copies of the card's columns go, the record's title is the title and
// the card's is derived, a party, a summary, a pause, a retry and a poll are typed columns, the pull requests a task
// mentions, the messages a ledger item posted, a poll's options and voters and a pull request's labels are rows of their
// own). Every old value is copied before its column is dropped; the record wins where a card column differed.
const V6 = `
UPDATE tasks SET thread_id = own_thread WHERE own_thread IS NOT NULL AND own_thread != thread_id;
--> statement-breakpoint
UPDATE tasks SET source = own_source WHERE own_source IS NOT NULL AND own_source != source;
--> statement-breakpoint
UPDATE tasks SET phase = own_phase WHERE own_phase IS NOT NULL AND own_phase != phase AND own_phase IN ('', 'working', 'waiting_owner', 'waiting_answer', 'paused', 'answered', 'nothing_to_do', 'stopped', 'failed');
--> statement-breakpoint
UPDATE tasks SET title = own_title WHERE own_title IS NOT NULL;
--> statement-breakpoint
UPDATE tasks SET project = json_extract(route, '$.project'), route_by = json_extract(route, '$.by'), route_why = json_extract(route, '$.why') WHERE route IS NOT NULL AND json_valid(route) AND json_extract(route, '$.by') IN ('repo', 'named', 'channel', 'thread', 'topic', 'default', 'checkout', 'earlier');
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN party_user TEXT;
--> statement-breakpoint
UPDATE tasks SET party = json_extract(own_party, '$.kind'), party_user = json_extract(own_party, '$.user') WHERE own_party IS NOT NULL AND json_valid(own_party) AND json_extract(own_party, '$.kind') IN ('owner', 'colleague', 'errand');
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN summary_count INTEGER;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN summary_ms INTEGER;
--> statement-breakpoint
UPDATE tasks SET summary = coalesce(json_extract(own_summary, '$.text'), summary), summary_count = json_extract(own_summary, '$.count'), summary_ms = CAST(ROUND(json_extract(own_summary, '$.at') * 1000) AS INTEGER) WHERE own_summary IS NOT NULL AND json_valid(own_summary);
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN paused_ms INTEGER;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN paused_run TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN paused_why TEXT CHECK (paused_why IS NULL OR paused_why IN ('limit', 'signin', 'slot'));
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN paused_told_ms INTEGER;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN paused_checked_ms INTEGER;
--> statement-breakpoint
UPDATE tasks SET
  paused_ms = CAST(ROUND(json_extract(paused, '$.at') * 1000) AS INTEGER),
  resumes_at_ms = CAST(ROUND(json_extract(paused, '$.resumes_at') * 1000) AS INTEGER),
  paused_run = json_extract(paused, '$.run'),
  paused_why = coalesce(json_extract(paused, '$.why'), 'limit'),
  paused_told_ms = CAST(ROUND(json_extract(paused, '$.told') * 1000) AS INTEGER),
  paused_checked_ms = CAST(ROUND(json_extract(paused, '$.checked') * 1000) AS INTEGER)
WHERE paused IS NOT NULL AND json_valid(paused);
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN retry_state TEXT CHECK (retry_state IS NULL OR retry_state IN ('idle', 'waiting', 'sent'));
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN retry_count INTEGER;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN retry_ms INTEGER;
--> statement-breakpoint
UPDATE tasks SET
  retry_state = json_extract(retry, '$.state'),
  retry_count = json_extract(retry, '$.count'),
  retry_ms = CAST(ROUND(json_extract(retry, '$.at') * 1000) AS INTEGER)
WHERE retry IS NOT NULL AND json_valid(retry);
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN poll_id TEXT;
--> statement-breakpoint
UPDATE tasks SET poll_id = poll;
--> statement-breakpoint
CREATE INDEX tasks_poll ON tasks (poll_id) WHERE poll_id IS NOT NULL;
--> statement-breakpoint
UPDATE tasks SET ended_ms = CAST(ROUND(unixepoch(ended, 'subsec') * 1000) AS INTEGER) WHERE ended_ms IS NULL AND ended IS NOT NULL AND ended != '' AND unixepoch(ended, 'subsec') IS NOT NULL;
--> statement-breakpoint
CREATE TABLE task_prs (
  task_id TEXT NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  url TEXT NOT NULL,
  PRIMARY KEY (task_id, position)
);
--> statement-breakpoint
CREATE INDEX task_prs_url ON task_prs (url);
--> statement-breakpoint
INSERT INTO task_prs (task_id, position, url) SELECT t.id, j.key, j.value FROM tasks t, json_each(t.prs) j WHERE t.prs IS NOT NULL AND json_valid(t.prs) AND j.type = 'text';
--> statement-breakpoint
CREATE TABLE ledger_item_msgs (
  item_id TEXT NOT NULL REFERENCES ledger_items (id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  channel TEXT NOT NULL,
  ts TEXT NOT NULL,
  PRIMARY KEY (item_id, position)
);
--> statement-breakpoint
INSERT INTO ledger_item_msgs (item_id, position, channel, ts) SELECT i.id, j.key, json_extract(j.value, '$[0]'), json_extract(j.value, '$[1]') FROM ledger_items i, json_each(i.msgs) j WHERE i.msgs IS NOT NULL AND json_valid(i.msgs) AND json_type(i.msgs) = 'array' AND j.type = 'array';
--> statement-breakpoint
CREATE TABLE poll_options (
  poll_id TEXT NOT NULL REFERENCES polls (id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  label TEXT NOT NULL,
  votes INTEGER NOT NULL,
  PRIMARY KEY (poll_id, position)
);
--> statement-breakpoint
CREATE TABLE poll_voters (
  poll_id TEXT NOT NULL,
  option INTEGER NOT NULL,
  position INTEGER NOT NULL,
  name TEXT NOT NULL,
  avatar TEXT NOT NULL,
  PRIMARY KEY (poll_id, option, position),
  FOREIGN KEY (poll_id, option) REFERENCES poll_options (poll_id, position) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO poll_options (poll_id, position, label, votes) SELECT p.id, o.key, json_extract(o.value, '$.label'), json_extract(o.value, '$.votes') FROM polls p, json_each(p.options) o WHERE p.options IS NOT NULL AND json_valid(p.options) AND json_type(p.options) = 'array';
--> statement-breakpoint
INSERT INTO poll_voters (poll_id, option, position, name, avatar) SELECT p.id, o.key, v.key, json_extract(v.value, '$.name'), json_extract(v.value, '$.avatar') FROM polls p, json_each(p.options) o, json_each(o.value, '$.voters') v WHERE p.options IS NOT NULL AND json_valid(p.options) AND json_type(p.options) = 'array';
--> statement-breakpoint
CREATE TABLE pull_labels (
  pull_id TEXT NOT NULL REFERENCES pulls (id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  name TEXT NOT NULL,
  color TEXT NOT NULL,
  PRIMARY KEY (pull_id, position)
);
--> statement-breakpoint
INSERT INTO pull_labels (pull_id, position, name, color) SELECT p.id, j.key, json_extract(j.value, '$.name'), json_extract(j.value, '$.color') FROM pulls p, json_each(p.labels) j WHERE p.labels IS NOT NULL AND json_valid(p.labels) AND json_type(p.labels) = 'array';
--> statement-breakpoint
ALTER TABLE tasks RENAME COLUMN own_key TO "key";
--> statement-breakpoint
ALTER TABLE tasks DROP COLUMN own_thread;
--> statement-breakpoint
ALTER TABLE tasks DROP COLUMN own_source;
--> statement-breakpoint
ALTER TABLE tasks DROP COLUMN own_phase;
--> statement-breakpoint
ALTER TABLE tasks DROP COLUMN own_title;
--> statement-breakpoint
ALTER TABLE tasks DROP COLUMN own_party;
--> statement-breakpoint
ALTER TABLE tasks DROP COLUMN own_summary;
--> statement-breakpoint
ALTER TABLE tasks DROP COLUMN route;
--> statement-breakpoint
ALTER TABLE tasks DROP COLUMN paused;
--> statement-breakpoint
ALTER TABLE tasks DROP COLUMN retry;
--> statement-breakpoint
ALTER TABLE tasks DROP COLUMN poll;
--> statement-breakpoint
ALTER TABLE tasks DROP COLUMN ended;
--> statement-breakpoint
ALTER TABLE tasks DROP COLUMN prs;
--> statement-breakpoint
ALTER TABLE ledger_items DROP COLUMN msgs;
--> statement-breakpoint
ALTER TABLE polls DROP COLUMN options;
--> statement-breakpoint
ALTER TABLE pulls DROP COLUMN labels;
`;

// v7: the channels table (each chat app's connection, which the companion rewrote on every beat) goes: it was a copy of
// what the channels service keeps, which the hub now reads from it.
const V7 = `
DROP TABLE IF EXISTS channels;
`;

// v8: the fingerprint of the sending rules a task's agent was last told; NULL on every task already open, so its next turn
// gets the current rules once.
const V8 = `
ALTER TABLE tasks ADD COLUMN "sending_rules" TEXT;
`;

// v9: vacation mode's call on a reply (safe to send without the owner's OK); NULL on every item already there.
const V9 = `
ALTER TABLE ledger_items ADD COLUMN "safe" INTEGER;
`;

// v10: the team watch's nudge (what a message to a teammate is about); NULL on every item already there.
const V10 = `
ALTER TABLE ledger_items ADD COLUMN "nudge" TEXT;
`;

// v11: the owner asked to approve a vacation reply first; NULL on every item already there.
const V11 = `
ALTER TABLE ledger_items ADD COLUMN "approve" INTEGER;
`;

// v12: the person a vacation reply answers (a case holds replies to several senders); NULL on every item already there.
const V12 = `
ALTER TABLE ledger_items ADD COLUMN "asker" TEXT;
`;

// v13: the messages table, one row for every message that went to a person or channel, and the rows the older events
// already hold: sent and files events (a vacation reply is told by its own vacation_sent event beside it), the team
// watch's reminders and the digests. The migration runs once, so the backfill does too; the events stay as they are.
const V13 = `
CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY, at_ms INTEGER NOT NULL, source TEXT NOT NULL, task TEXT,
  "to" TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '', text TEXT NOT NULL DEFAULT '',
  files TEXT NOT NULL DEFAULT '[]', link TEXT NOT NULL DEFAULT '', ok BOOLEAN NOT NULL DEFAULT 1);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS messages_at ON messages (at_ms);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS messages_source ON messages (source, at_ms);
--> statement-breakpoint
INSERT INTO messages (at_ms, source, task, "to", title, text, ok)
SELECT e.at_ms,
  CASE
    WHEN e.title LIKE 'Review%' OR e.title LIKE '% reviewed your pull request%' THEN 'review'
    WHEN e.title LIKE 'Product update%' OR e.title LIKE 'Poll%' OR e.title LIKE 'Message edited%'
      OR e.title LIKE 'Message sent to%' OR e.title LIKE 'Message posted in%' THEN 'post'
    WHEN e.title LIKE 'Test message%' THEN 'notice'
    WHEN e.title LIKE '% login to %' THEN 'login'
    WHEN EXISTS (SELECT 1 FROM events v WHERE v.kind = 'vacation_sent' AND v.task = e.task
      AND abs(v.at_ms - e.at_ms) < 60000) THEN 'vacation'
    ELSE 'message'
  END,
  e.task, COALESCE(e."to", ''), COALESCE(e.title, ''), COALESCE(e.detail, ''), e.ok
FROM events e WHERE e.kind IN ('sent', 'files') ORDER BY e.at_ms, e.id;
--> statement-breakpoint
INSERT INTO messages (at_ms, source, task, "to", title, text, ok)
SELECT e.at_ms, 'vacation', e.task, COALESCE(e."to", ''), COALESCE(e.title, ''), COALESCE(e.detail, ''), e.ok
FROM events e WHERE e.kind = 'vacation_sent' AND NOT EXISTS (SELECT 1 FROM events s WHERE s.kind IN ('sent', 'files')
  AND s.task = e.task AND abs(s.at_ms - e.at_ms) < 60000)
ORDER BY e.at_ms, e.id;
--> statement-breakpoint
INSERT INTO messages (at_ms, source, task, "to", title, text, ok)
SELECT e.at_ms, 'reminder', e.task, COALESCE(e."to", ''), COALESCE(e.title, ''),
  CASE WHEN json_valid(e.detail) THEN COALESCE(json_extract(e.detail, '$.text'), '') ELSE COALESCE(e.detail, '') END, e.ok
FROM events e WHERE e.kind = 'vacation_team_nudged' ORDER BY e.at_ms, e.id;
--> statement-breakpoint
INSERT INTO messages (at_ms, source, task, "to", title, text, ok)
SELECT e.at_ms, 'digest', e.task, 'you', COALESCE(e.title, ''), COALESCE(e.detail, ''), e.ok
FROM events e WHERE e.kind = 'vacation_digest' ORDER BY e.at_ms, e.id;
`;

// v14: an errand's topic, kept so its head card reads the same at every phase.
const V14 = `
ALTER TABLE tasks ADD COLUMN "what" TEXT;
`;

// v15: where a message is (its channel, ts and thread) and why one did not go, so the digest's thread, a failed send and
// the activity feed read the messages table alone. The latest digests' "<channel> <ts>" kept in the vacation record are
// put on their rows (a digest is Slack's, whose link ends in the ts without its dot).
const V15 = `
ALTER TABLE messages ADD COLUMN "channel" TEXT;
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN "ts" TEXT;
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN "thread" TEXT;
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN "why" TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS messages_ts ON messages (channel, ts);
--> statement-breakpoint
UPDATE messages SET
  channel = (SELECT substr(d.value, 1, instr(d.value, ' ') - 1) FROM store s, json_each(s.value, '$.digests') d
    WHERE s.key = 'vacation' AND messages.link LIKE '%' || replace(substr(d.value, instr(d.value, ' ') + 1), '.', '')),
  ts = (SELECT substr(d.value, instr(d.value, ' ') + 1) FROM store s, json_each(s.value, '$.digests') d
    WHERE s.key = 'vacation' AND messages.link LIKE '%' || replace(substr(d.value, instr(d.value, ' ') + 1), '.', ''))
WHERE source = 'digest' AND link != '' AND json_valid((SELECT value FROM store WHERE key = 'vacation'));
`;

// v16: what a review's trace needs of the review itself: the request that asked for it (the trace's key until its task
// exists), how it was asked, the earlier review it asks again, the Docket hand-over it answers, when its review.json
// was handed over and what publishing it did; and the indexes that find a review by its PR and a task's events and messages.
const V16 = `
ALTER TABLE reviews ADD COLUMN "request_id" TEXT;
--> statement-breakpoint
ALTER TABLE reviews ADD COLUMN "via" TEXT;
--> statement-breakpoint
ALTER TABLE reviews ADD COLUMN "rereview_of" TEXT;
--> statement-breakpoint
ALTER TABLE reviews ADD COLUMN "handover" TEXT;
--> statement-breakpoint
ALTER TABLE reviews ADD COLUMN "handed_ms" INTEGER;
--> statement-breakpoint
ALTER TABLE reviews ADD COLUMN "publish" JSON;
--> statement-breakpoint
ALTER TABLE reviews ADD COLUMN "refused_ms" INTEGER;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS reviews_review ON reviews (review_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS reviews_pr ON reviews (repo, number);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS reviews_request ON reviews (request_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS events_task ON events (task, at_ms);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS messages_task ON messages (task, at_ms);
`;

// v17: the chat states table, one row for each T3 chat the companion opened or drives: the record that owns it, the state it
// was last found or put in, and what the record stood at then (chat-state's manager keeps the owner's own choices apart
// from its own).
const V17 = `
CREATE TABLE IF NOT EXISTS chat_states (
  thread_id TEXT PRIMARY KEY NOT NULL,
  owner_type TEXT NOT NULL,
  owner_key TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT '',
  state_ms INTEGER NOT NULL DEFAULT 0,
  sig TEXT NOT NULL DEFAULT '',
  owner_left INTEGER NOT NULL DEFAULT 0,
  checked_ms INTEGER NOT NULL DEFAULT 0,
  created_ms INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS chat_states_owner ON chat_states (owner_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS chat_states_state ON chat_states (state);
`;

// 0000 to 0004 are what the one-time steps of columns.ts and fold.ts were written for: they run between them and 0005.
export const LEGACY_COMPANION_MIGRATIONS: MigrationsJournal = [
  { name: '0000_baseline', timestamp: Date.UTC(2026, 11, 3), sql: BASELINE },
  { name: '0001_v2', timestamp: Date.UTC(2026, 11, 8), sql: V2 },
  { name: '0002_columns', timestamp: Date.UTC(2026, 11, 9), sql: V3 },
  { name: '0003_polls_pulls', timestamp: Date.UTC(2026, 11, 10), sql: V4 },
  { name: '0004_time_ms', timestamp: Date.UTC(2026, 11, 11), sql: V5 },
];

export const COMPANION_MIGRATIONS: MigrationsJournal = [
  ...LEGACY_COMPANION_MIGRATIONS,
  { name: '0005_tasks_columns', timestamp: Date.UTC(2026, 11, 12), sql: V6 },
  { name: '0006_drop_channels', timestamp: Date.UTC(2026, 11, 13), sql: V7 },
  { name: '0007_sending_rules', timestamp: Date.UTC(2026, 11, 14), sql: V8 },
  { name: '0008_vacation_safe', timestamp: Date.UTC(2026, 11, 15), sql: V9 },
  { name: '0009_vacation_nudge', timestamp: Date.UTC(2026, 11, 16), sql: V10 },
  { name: '0010_vacation_approve', timestamp: Date.UTC(2026, 11, 17), sql: V11 },
  { name: '0011_vacation_asker', timestamp: Date.UTC(2026, 11, 18), sql: V12 },
  { name: '0012_messages', timestamp: Date.UTC(2026, 11, 19), sql: V13 },
  { name: '0013_task_what', timestamp: Date.UTC(2026, 11, 20), sql: V14 },
  { name: '0014_messages_where', timestamp: Date.UTC(2026, 11, 21), sql: V15 },
  { name: '0015_reviews_trace', timestamp: Date.UTC(2026, 11, 22), sql: V16 },
  { name: '0016_chat_states', timestamp: Date.UTC(2026, 11, 23), sql: V17 },
];

// config.db as the hub makes it (the hub runs these; the companion only reads). Home, paused and the features' values are
// the channels service's, on each attachment; an older config.db's channel_settings and channel_features tables are
// handed to it by the hub, then dropped (so no migration here drops them: it would run before the hand-over).
export const CONFIG_SQL = `
CREATE TABLE IF NOT EXISTS notice_prefs (kind TEXT PRIMARY KEY, dest TEXT NOT NULL, updated FLOAT NOT NULL,
  by TEXT NOT NULL DEFAULT '');
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS routing_rules (id TEXT PRIMARY KEY, position INTEGER NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT 1, "match" JSON NOT NULL, action JSON NOT NULL, note TEXT NOT NULL DEFAULT '',
  updated FLOAT NOT NULL, by TEXT NOT NULL DEFAULT '');
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS instructions (scope TEXT PRIMARY KEY, text TEXT NOT NULL DEFAULT '', updated FLOAT NOT NULL,
  by TEXT NOT NULL DEFAULT '');
`;

// config.db's times as integer ms in columns named for it, as companion.db's (V5).
const CONFIG_V1 = `
ALTER TABLE notice_prefs ADD COLUMN "updated_ms" INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE notice_prefs SET "updated_ms" = CAST(ROUND("updated" * 1000) AS INTEGER);
--> statement-breakpoint
ALTER TABLE notice_prefs DROP COLUMN "updated";
--> statement-breakpoint
ALTER TABLE routing_rules ADD COLUMN "updated_ms" INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE routing_rules SET "updated_ms" = CAST(ROUND("updated" * 1000) AS INTEGER);
--> statement-breakpoint
ALTER TABLE routing_rules DROP COLUMN "updated";
--> statement-breakpoint
ALTER TABLE instructions ADD COLUMN "updated_ms" INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE instructions SET "updated_ms" = CAST(ROUND("updated" * 1000) AS INTEGER);
--> statement-breakpoint
ALTER TABLE instructions DROP COLUMN "updated";
`;

export const CONFIG_MIGRATIONS: MigrationsJournal = [
  { name: '0000_baseline', timestamp: Date.UTC(2026, 11, 3), sql: CONFIG_SQL },
  { name: '0001_time_ms', timestamp: Date.UTC(2026, 11, 11), sql: CONFIG_V1 },
];
