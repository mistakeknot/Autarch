// Staged, expand-only migrations [D-10].
//
// schema_meta holds schema_version and min_reader_version. A migration only adds
// tables, nullable or defaulted columns, or indexes that current data satisfies.
// Nothing is dropped, renamed or retyped. An instance whose code version is below
// min_reader_version refuses to start.
//
// v3 is forward-only (plan 1.3.8): it raises min_reader_version to 3, and it migrates only
// while this connection is the only one open on the file, after a written and verified
// backup (backup.ts). Rollback is a restore from that backup, never a v2 reading a v3 file.
import type Database from "better-sqlite3";
import {
  acquireHold,
  backupBeforeMigrate,
  releaseHold,
  type BackupResult,
  type BackupTestSeams,
} from "./backup.js";

export { BackupNotVerifiedError, QuiesceRequiredError } from "./backup.js";

/** The schema version this code writes and the highest it can read. */
export const CODE_VERSION = 10;

export interface Migration {
  version: number;
  /** Raised only when the new form is unreadable by older code. Expand-only means: rarely. */
  minReaderVersion?: number;
  sql: string;
}

export class SchemaTooNewError extends Error {
  readonly code = "schema-too-new";
  constructor(
    readonly minReaderVersion: number,
    readonly codeVersion: number,
  ) {
    super(
      `database requires reader version ${minReaderVersion}, this plugin is version ${codeVersion}; upgrade the plugin`,
    );
  }
}

const V1 = `
CREATE TABLE requests (
  request_id TEXT PRIMARY KEY,
  identity TEXT NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('decision','mention')),
  decision_id TEXT NOT NULL,
  thread TEXT,
  at TEXT NOT NULL
);
CREATE TABLE decisions (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL UNIQUE,
  identity TEXT NOT NULL,
  revision TEXT NOT NULL,
  semantic_key TEXT NOT NULL,
  subject TEXT NOT NULL,
  kind TEXT NOT NULL,
  ask_key TEXT,
  project TEXT NOT NULL,
  project_root TEXT,
  root_dev TEXT,
  root_ino TEXT,
  asker TEXT NOT NULL,
  thread TEXT NOT NULL,
  owner_thread TEXT,
  body_json TEXT NOT NULL,
  supersedes TEXT UNIQUE REFERENCES decisions(id),
  delegable INTEGER NOT NULL DEFAULT 1,
  filed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  withdrawn_at TEXT,
  resolved_at TEXT
);
CREATE INDEX decisions_thread ON decisions(thread);
CREATE INDEX decisions_semantic ON decisions(semantic_key);
CREATE TABLE picks (
  decision_id TEXT PRIMARY KEY REFERENCES decisions(id),
  pick_id TEXT NOT NULL UNIQUE,
  option_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  "by" TEXT NOT NULL,
  surface TEXT NOT NULL CHECK (surface IN ('home','overlay','cli')),
  reason TEXT,
  picked_at TEXT NOT NULL,
  params_hash TEXT
);
CREATE TABLE obligations (
  id TEXT PRIMARY KEY,
  decision_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending','sending','queued','uncertain','done','undeliverable','dismissed')),
  attempt INTEGER NOT NULL DEFAULT 0,
  recipient TEXT,
  payload TEXT,
  op TEXT UNIQUE,
  after_id TEXT REFERENCES obligations(id),
  voided_at TEXT,
  resend_permit INTEGER NOT NULL DEFAULT 0,
  resend_click TEXT,
  last_error TEXT,
  next_try_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX obligations_decision ON obligations(decision_id);
CREATE INDEX obligations_state ON obligations(state, next_try_at);
CREATE TABLE attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  obligation_id TEXT NOT NULL REFERENCES obligations(id),
  n INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('sending','queued','delivered','not-delivered','uncertain')),
  handle TEXT,
  evidence TEXT,
  error TEXT,
  at TEXT NOT NULL,
  UNIQUE (obligation_id, n)
);
CREATE TABLE queue_events (
  queued_row TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE TABLE mentions (
  decision_id TEXT NOT NULL,
  thread TEXT NOT NULL,
  request_id TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (decision_id, thread)
);
CREATE TABLE events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  type TEXT NOT NULL,
  decision_id TEXT,
  detail_json TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE seen (
  account TEXT NOT NULL,
  item_id TEXT NOT NULL,
  seen_at TEXT NOT NULL,
  PRIMARY KEY (account, item_id)
);
CREATE TABLE notes (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  text TEXT NOT NULL,
  cites_json TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE settings_kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT INTO settings_kv(key, value) VALUES ('store_id', lower(hex(randomblob(16))));
`;

// Interim approvals (Task 1.13): a record of what mk approved, never an authorization. The
// `authorizing` column is pinned to 0 by CHECK; the events table cannot be edited.
const V2 = `
CREATE TABLE approvals (
  approval_id TEXT PRIMARY KEY,
  decision_id TEXT NOT NULL UNIQUE REFERENCES decisions(id),
  option_id TEXT NOT NULL,
  pick_id TEXT NOT NULL,
  account TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('merge','deploy','release')),
  target TEXT NOT NULL,
  identity TEXT NOT NULL,
  minted_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  authorizing INTEGER NOT NULL DEFAULT 0 CHECK (authorizing = 0)
);
CREATE INDEX approvals_tuple ON approvals(kind, target, identity);
CREATE TABLE approval_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('minted','checked','revoked')),
  approval_id TEXT,
  detail_json TEXT NOT NULL
);
CREATE TRIGGER approval_events_no_update BEFORE UPDATE ON approval_events
BEGIN SELECT RAISE(ABORT, 'approval_events is append-only'); END;
CREATE TRIGGER approval_events_no_delete BEFORE DELETE ON approval_events
BEGIN SELECT RAISE(ABORT, 'approval_events is append-only'); END;
`;

// Home S1 on bb tasks (plan 1.1-1.3, Task 2.3). Stored asks stay v1; card generations are rows of
// `decisions` with source = 'card'. Every immutability rule is a trigger, so no code path (a stale
// build included) can bypass it.
const V3 = `
CREATE TABLE cards (
  task_id TEXT PRIMARY KEY,
  project_id TEXT,
  card_key TEXT,
  title TEXT,
  request_key TEXT,
  request_identity TEXT,
  asking_thread TEXT,
  routing_mode TEXT CHECK (routing_mode IN ('thread','pull')),
  routed_thread TEXT,
  routing_check_at TEXT,
  state TEXT NOT NULL DEFAULT 'observed' CHECK (state IN ('observed','display','open','ruled','closed')),
  display_reason TEXT,
  root_state TEXT,
  root_reason TEXT,
  changed_after_ruling INTEGER NOT NULL DEFAULT 0,
  home_unlabelled_at TEXT,
  next_check_at TEXT,
  check_attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT,
  updated_at TEXT,
  status TEXT,
  labelled INTEGER,
  blocks_json TEXT,
  first_seen_at TEXT,
  last_seen_at TEXT,
  deleted_at TEXT
);
CREATE INDEX cards_state ON cards(state, next_check_at);
CREATE TRIGGER cards_routing_frozen BEFORE UPDATE OF routing_mode, routed_thread ON cards
WHEN (OLD.routing_mode IS NOT NULL AND NEW.routing_mode IS NOT OLD.routing_mode)
  OR (OLD.routed_thread IS NOT NULL AND NEW.routed_thread IS NOT OLD.routed_thread)
BEGIN SELECT RAISE(ABORT, 'cards routing is frozen at first materialization'); END;

CREATE TABLE card_requests (
  request_key TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  identity TEXT NOT NULL,
  registered_at TEXT NOT NULL
);
CREATE TRIGGER card_requests_no_update BEFORE UPDATE ON card_requests
BEGIN SELECT RAISE(ABORT, 'card_requests is insert-only'); END;
CREATE TRIGGER card_requests_no_delete BEFORE DELETE ON card_requests
BEGIN SELECT RAISE(ABORT, 'card_requests is insert-only'); END;

ALTER TABLE decisions ADD COLUMN source TEXT NOT NULL DEFAULT 'home' CHECK (source IN ('home','card'));
ALTER TABLE decisions ADD COLUMN task_id TEXT;
ALTER TABLE decisions ADD COLUMN generation INTEGER;
ALTER TABLE decisions ADD COLUMN tasks_project_id TEXT;
ALTER TABLE decisions ADD COLUMN card_fp TEXT;
CREATE UNIQUE INDEX decisions_task_generation ON decisions(task_id, generation) WHERE task_id IS NOT NULL;

CREATE TRIGGER decisions_ask_immutable BEFORE UPDATE OF body_json, revision, identity, subject, semantic_key, card_fp ON decisions
WHEN OLD.body_json IS NOT NEW.body_json OR OLD.revision IS NOT NEW.revision OR OLD.identity IS NOT NEW.identity
  OR OLD.subject IS NOT NEW.subject OR OLD.semantic_key IS NOT NEW.semantic_key OR OLD.card_fp IS NOT NEW.card_fp
BEGIN SELECT RAISE(ABORT, 'decisions ask is immutable'); END;

CREATE TRIGGER decisions_card_link BEFORE UPDATE OF source, task_id, generation, tasks_project_id ON decisions
WHEN OLD.source IS NOT NEW.source
  OR OLD.task_id IS NOT NEW.task_id
  OR OLD.generation IS NOT NEW.generation
  OR OLD.tasks_project_id IS NOT NEW.tasks_project_id
BEGIN SELECT RAISE(ABORT, 'decisions card link: columns are fixed at insert'); END;

CREATE TRIGGER decisions_home_insert BEFORE INSERT ON decisions
WHEN NEW.source = 'home' AND (NEW.task_id IS NOT NULL OR NEW.generation IS NOT NULL OR NEW.tasks_project_id IS NOT NULL)
BEGIN SELECT RAISE(ABORT, 'decisions card link: a home row never carries a link column'); END;

CREATE TABLE decision_blocks (
  decision_id TEXT NOT NULL REFERENCES decisions(id),
  ref TEXT NOT NULL,
  PRIMARY KEY (decision_id, ref)
);
CREATE TRIGGER decision_blocks_no_update BEFORE UPDATE ON decision_blocks
BEGIN SELECT RAISE(ABORT, 'decision_blocks is insert-only'); END;
CREATE TRIGGER decision_blocks_no_delete BEFORE DELETE ON decision_blocks
BEGIN SELECT RAISE(ABORT, 'decision_blocks is insert-only'); END;

CREATE TABLE card_writes (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  decision_id TEXT NOT NULL REFERENCES decisions(id),
  kind TEXT NOT NULL CHECK (kind IN ('comment','unlabel','relabel')),
  payload TEXT,
  state TEXT NOT NULL DEFAULT 'pending',
  attempt INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_try_at TEXT,
  updated_at TEXT,
  UNIQUE (decision_id, kind)
);
CREATE INDEX card_writes_due ON card_writes(state, next_try_at);

CREATE TABLE project_bindings (
  tasks_project_id TEXT PRIMARY KEY,
  home_project TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('suggested','confirmed','rejected')),
  suggested_at TEXT,
  confirmed_at TEXT
);

-- Written by migrate() in the same transaction as the DDL (plan 1.3.8 step 7).
CREATE TABLE migration_log (
  version INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  backup_path TEXT,
  digest TEXT,
  table_counts_json TEXT
);
`;


// Home Your move (plan mk-okek.24). Expand-only: no min_reader bump, so a v3 reader still opens a v4
// database (it ignores `moves`). A move is one thing mk owes, keyed by (task ULID, generation).
const V4 = `
CREATE TABLE moves (
  task_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('script','pr','read','context')),
  payload_json TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','claimed','closed')),
  opened_by TEXT NOT NULL CHECK (opened_by IN ('card','pick')),
  opened_at TEXT NOT NULL,
  claimed_at TEXT,
  claimed_by TEXT,
  closed_at TEXT,
  closed_by TEXT,
  evidence TEXT,
  -- What the script itself reported: kept apart from what mk said he did. Reported, never verified.
  report_state TEXT CHECK (report_state IS NULL OR report_state IN ('succeeded','failed','no-report')),
  report_json TEXT,
  report_at TEXT,
  report_deadline_at TEXT,
  skipped_at TEXT,
  hidden_by TEXT,
  hidden_at TEXT,
  last_checked_at TEXT,
  last_error TEXT,
  PRIMARY KEY (task_id, generation)
);
CREATE INDEX moves_state ON moves(state, opened_at);
-- Closing the tasks card of a move Home filed (label mk-move) after the move closes. One row per move.
CREATE TABLE move_closes (
  task_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','done','skipped')),
  attempt INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_try_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (task_id, generation)
);
-- Conversation on the card. A read-only mirror of the tasks card's comments: display only, never an input
-- to any decision. author_id is the id the tasks plugin recorded (thread id, or null); the author class is derived
-- from it, never from the text.
CREATE TABLE card_comments (
  task_id TEXT NOT NULL,
  comment_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  author_name TEXT NOT NULL,
  author_id TEXT,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (task_id, comment_id)
);
CREATE INDEX card_comments_task ON card_comments(task_id, created_at, comment_id);
-- When the comments of a card were last read, and whether the last read failed ("comments may be stale").
CREATE TABLE card_comment_polls (
  task_id TEXT PRIMARY KEY,
  last_ok_at TEXT,
  last_attempt_at TEXT NOT NULL,
  last_error TEXT
);
-- How far mk has read a card's conversation (unread dots). One row per card.
CREATE TABLE card_seen (
  task_id TEXT PRIMARY KEY,
  seen_through TEXT NOT NULL,
  seen_at TEXT NOT NULL
);
`;

// v5 (mk-mpa66): one additive nullable column, the filesystem UUID of the project root at filing. It lets the ruling
// writer accept a device-number change after a reboot only for the same filesystem. Rows filed before it have
// no UUID and stay null: nothing independent shows which filesystem a legacy root was filed on, so they get no
// relaxation and keep the strict device+inode check.
const V5 = `
ALTER TABLE decisions ADD COLUMN root_fsid TEXT;
`;

// v6 (mk-tv70n.7): the optional blocker urgency of an ask and the result of its phone push. Four additive nullable
// columns. urgency is "blocker" or null. push_sent_at/push_id/push_capped record the one push made for the card
// (push_capped is 0 or 1). Rows filed before it read as unset: no urgency, no push.
const V6 = `
ALTER TABLE decisions ADD COLUMN urgency TEXT;
ALTER TABLE decisions ADD COLUMN push_sent_at TEXT;
ALTER TABLE decisions ADD COLUMN push_id TEXT;
ALTER TABLE decisions ADD COLUMN push_capped INTEGER;
ALTER TABLE decisions ADD COLUMN push_attempts INTEGER;
ALTER TABLE decisions ADD COLUMN push_last_attempt_at TEXT;
-- The push retry pass reads only this index: a row leaves it when it pushes, is withdrawn or resolved, or is settled
-- (push_attempts raised to 6, the attempt limit, for a spent ask or a generation of an ask that already pushed). The 6
-- is the service's MAX_PUSH_ATTEMPTS; the retry query repeats the same terms so the planner can use the index.
CREATE INDEX decisions_blocker_pending ON decisions(filed_at, id)
  WHERE urgency = 'blocker' AND push_sent_at IS NULL AND COALESCE(push_attempts, 0) < 6 AND withdrawn_at IS NULL AND resolved_at IS NULL;
`;

// PR2 persistence only. Existing scheduling and card writes are untouched. Nullable
// evidence represents unavailable data, including a selected option without on_pick.
const V7 = `
CREATE TABLE pick_actions (
  pick_id TEXT NOT NULL PRIMARY KEY,
  decision_id TEXT NOT NULL UNIQUE,
  task_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  revision TEXT NOT NULL,
  card_fp TEXT NOT NULL,
  declaration_json TEXT CHECK (declaration_json IS NULL OR json_valid(declaration_json)),
  declaration_sha256 TEXT,
  relay_text TEXT,
  relay_sha256 TEXT,
  asker TEXT NOT NULL,
  blocks_decision_id TEXT NOT NULL,
  target_thread TEXT,
  target_title TEXT,
  target_project_id TEXT,
  target_project_name TEXT,
  capture_mode TEXT NOT NULL CHECK (capture_mode IN ('off','shadow','live')),
  capture_epoch INTEGER NOT NULL CHECK (capture_epoch >= 0),
  policy_version INTEGER NOT NULL CHECK (policy_version > 0),
  captured_at TEXT NOT NULL CHECK (captured_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]*'
    AND julianday(captured_at) IS NOT NULL),
  evaluation_deadline_at TEXT NOT NULL CHECK (evaluation_deadline_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]*'
    AND julianday(evaluation_deadline_at) IS NOT NULL
    AND julianday(evaluation_deadline_at) > julianday(captured_at)),
  evaluation_json TEXT CHECK (evaluation_json IS NULL OR json_valid(evaluation_json)),
  evaluation_started_at TEXT,
  evaluated_at TEXT,
  disposition TEXT NOT NULL DEFAULT 'pending' CHECK (disposition IN ('pending','automatic','fallback','cancelled')),
  ruling_op TEXT UNIQUE,
  relay_op TEXT UNIQUE,
  fallback_op TEXT UNIQUE,
  receipt_op TEXT UNIQUE,
  status_op TEXT UNIQUE,
  updated_at TEXT,
  CHECK ((declaration_json IS NULL) = (declaration_sha256 IS NULL)),
  CHECK ((relay_text IS NULL) = (relay_sha256 IS NULL))
);
CREATE INDEX pick_actions_generation ON pick_actions(task_id, generation);
CREATE INDEX pick_actions_deadline ON pick_actions(disposition, evaluation_deadline_at);
-- BEFORE INSERT has an undefined NEW.rowid when omitted. Validate the allocated
-- rowid AFTER INSERT; ABORT also restores any victim deleted by REPLACE.
CREATE TRIGGER pick_actions_positive_rowid AFTER INSERT ON pick_actions
WHEN NEW.rowid < 1
BEGIN SELECT RAISE(ABORT, 'pick action requires positive rowid'); END;
CREATE TRIGGER pick_actions_no_replace BEFORE INSERT ON pick_actions
WHEN EXISTS (SELECT 1 FROM pick_actions WHERE pick_id=NEW.pick_id OR decision_id=NEW.decision_id
  OR ruling_op=NEW.ruling_op OR relay_op=NEW.relay_op OR fallback_op=NEW.fallback_op
  OR receipt_op=NEW.receipt_op OR status_op=NEW.status_op OR (NEW.rowid>=1 AND rowid=NEW.rowid))
BEGIN SELECT RAISE(ABORT, 'pick action identity already exists'); END;
CREATE TRIGGER pick_actions_no_update_replace BEFORE UPDATE ON pick_actions
WHEN EXISTS (SELECT 1 FROM pick_actions WHERE rowid != OLD.rowid AND (pick_id=NEW.pick_id OR decision_id=NEW.decision_id
  OR ruling_op=NEW.ruling_op OR relay_op=NEW.relay_op OR fallback_op=NEW.fallback_op
  OR receipt_op=NEW.receipt_op OR status_op=NEW.status_op OR rowid=NEW.rowid))
BEGIN SELECT RAISE(ABORT, 'pick action identity already exists'); END;
CREATE TRIGGER pick_actions_terminal BEFORE UPDATE ON pick_actions
WHEN OLD.disposition IN ('fallback','cancelled') AND NEW.disposition IS NOT OLD.disposition
BEGIN SELECT RAISE(ABORT, 'pick action disposition is terminal'); END;
CREATE TRIGGER pick_actions_snapshot BEFORE UPDATE ON pick_actions
WHEN OLD.pick_id IS NOT NEW.pick_id OR OLD.decision_id IS NOT NEW.decision_id
  OR OLD.rowid IS NOT NEW.rowid
  OR OLD.task_id IS NOT NEW.task_id OR OLD.generation IS NOT NEW.generation
  OR OLD.revision IS NOT NEW.revision OR OLD.card_fp IS NOT NEW.card_fp
  OR OLD.declaration_json IS NOT NEW.declaration_json OR OLD.declaration_sha256 IS NOT NEW.declaration_sha256
  OR OLD.relay_text IS NOT NEW.relay_text OR OLD.relay_sha256 IS NOT NEW.relay_sha256
  OR OLD.asker IS NOT NEW.asker OR OLD.blocks_decision_id IS NOT NEW.blocks_decision_id
  OR OLD.target_thread IS NOT NEW.target_thread OR OLD.target_title IS NOT NEW.target_title
  OR OLD.target_project_id IS NOT NEW.target_project_id OR OLD.target_project_name IS NOT NEW.target_project_name
  OR OLD.capture_mode IS NOT NEW.capture_mode OR OLD.capture_epoch IS NOT NEW.capture_epoch
  OR OLD.policy_version IS NOT NEW.policy_version OR OLD.captured_at IS NOT NEW.captured_at
  OR OLD.evaluation_deadline_at IS NOT NEW.evaluation_deadline_at
BEGIN SELECT RAISE(ABORT, 'pick action snapshot is immutable'); END;
CREATE TRIGGER pick_actions_operations BEFORE UPDATE ON pick_actions
WHEN (OLD.ruling_op IS NOT NULL AND OLD.ruling_op IS NOT NEW.ruling_op)
  OR (OLD.relay_op IS NOT NULL AND OLD.relay_op IS NOT NEW.relay_op)
  OR (OLD.fallback_op IS NOT NULL AND OLD.fallback_op IS NOT NEW.fallback_op)
  OR (OLD.receipt_op IS NOT NULL AND OLD.receipt_op IS NOT NEW.receipt_op)
  OR (OLD.status_op IS NOT NULL AND OLD.status_op IS NOT NEW.status_op)
BEGIN SELECT RAISE(ABORT, 'pick action operation identity is frozen'); END;
CREATE TRIGGER pick_actions_no_delete BEFORE DELETE ON pick_actions
BEGIN SELECT RAISE(ABORT, 'pick action identity is permanent'); END;

CREATE TABLE pick_note_fences (
  decision_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  note_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  posting_state TEXT NOT NULL DEFAULT 'pending' CHECK (posting_state IN ('pending','recorded','failed')),
  posting_attempted_at TEXT,
  posted_at TEXT,
  comment_id TEXT,
  last_error TEXT,
  PRIMARY KEY (decision_id, note_id)
);
CREATE INDEX pick_note_fences_generation ON pick_note_fences(task_id, generation);
CREATE TRIGGER pick_note_fences_positive_rowid AFTER INSERT ON pick_note_fences
WHEN NEW.rowid < 1
BEGIN SELECT RAISE(ABORT, 'pick note fence requires positive rowid'); END;
CREATE TRIGGER pick_note_fences_no_replace BEFORE INSERT ON pick_note_fences
WHEN EXISTS (SELECT 1 FROM pick_note_fences WHERE (decision_id=NEW.decision_id AND note_id=NEW.note_id)
  OR (NEW.rowid>=1 AND rowid=NEW.rowid))
BEGIN SELECT RAISE(ABORT, 'pick note fence identity already exists'); END;
CREATE TRIGGER pick_note_fences_identity BEFORE UPDATE ON pick_note_fences
WHEN OLD.decision_id IS NOT NEW.decision_id OR OLD.task_id IS NOT NEW.task_id
  OR OLD.rowid IS NOT NEW.rowid
  OR OLD.generation IS NOT NEW.generation OR OLD.note_id IS NOT NEW.note_id OR OLD.created_at IS NOT NEW.created_at
BEGIN SELECT RAISE(ABORT, 'pick note fence identity is immutable'); END;
CREATE TRIGGER pick_note_fences_no_delete BEFORE DELETE ON pick_note_fences
BEGIN SELECT RAISE(ABORT, 'pick note fences are permanent'); END;

CREATE TABLE pick_handler_control (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  mode TEXT NOT NULL DEFAULT 'off' CHECK (mode IN ('off','shadow','live')),
  epoch INTEGER NOT NULL DEFAULT 0 CHECK (epoch >= 0),
  owner_enablement_json TEXT CHECK (owner_enablement_json IS NULL OR json_valid(owner_enablement_json)),
  reviewed_build TEXT,
  reviewed_scope_json TEXT CHECK (reviewed_scope_json IS NULL OR json_valid(reviewed_scope_json)),
  enabled_cells_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(enabled_cells_json) AND json_type(enabled_cells_json) = 'array'),
  updated_at TEXT,
  CHECK (mode != 'live' OR (owner_enablement_json IS NOT NULL AND json_type(owner_enablement_json) = 'object'
    AND reviewed_build IS NOT NULL AND length(reviewed_build) > 0 AND reviewed_scope_json IS NOT NULL
    AND json_type(reviewed_scope_json) = 'object'
    AND json_array_length(enabled_cells_json) > 0))
);
CREATE TRIGGER pick_handler_cells_insert BEFORE INSERT ON pick_handler_control
WHEN EXISTS (SELECT 1 FROM json_each(NEW.enabled_cells_json)
  WHERE type != 'text' OR value NOT IN ('instruction:github-pr','instruction:none','ruling-only:github-pr','ruling-only:none'))
  OR EXISTS (SELECT 1 FROM json_each(NEW.enabled_cells_json) GROUP BY value HAVING count(*) > 1)
BEGIN SELECT RAISE(ABORT, 'unsupported pick handler cell'); END;
CREATE TRIGGER pick_handler_cells_update BEFORE UPDATE ON pick_handler_control
WHEN EXISTS (SELECT 1 FROM json_each(NEW.enabled_cells_json)
  WHERE type != 'text' OR value NOT IN ('instruction:github-pr','instruction:none','ruling-only:github-pr','ruling-only:none'))
  OR EXISTS (SELECT 1 FROM json_each(NEW.enabled_cells_json) GROUP BY value HAVING count(*) > 1)
BEGIN SELECT RAISE(ABORT, 'unsupported pick handler cell'); END;
CREATE TRIGGER pick_handler_epoch BEFORE UPDATE ON pick_handler_control
WHEN NEW.epoch < OLD.epoch OR ((NEW.mode IS NOT OLD.mode OR NEW.enabled_cells_json IS NOT OLD.enabled_cells_json
  OR NEW.owner_enablement_json IS NOT OLD.owner_enablement_json OR NEW.reviewed_build IS NOT OLD.reviewed_build
  OR NEW.reviewed_scope_json IS NOT OLD.reviewed_scope_json) AND NEW.epoch <= OLD.epoch)
BEGIN SELECT RAISE(ABORT, 'pick handler changes require a newer epoch'); END;
CREATE TRIGGER pick_handler_enablement BEFORE UPDATE ON pick_handler_control
WHEN NEW.mode = 'live' AND (OLD.mode != 'live' OR NEW.enabled_cells_json IS NOT OLD.enabled_cells_json
  OR NEW.reviewed_build IS NOT OLD.reviewed_build OR NEW.reviewed_scope_json IS NOT OLD.reviewed_scope_json)
  AND NEW.owner_enablement_json IS OLD.owner_enablement_json
BEGIN SELECT RAISE(ABORT, 'live enablement requires new owner evidence'); END;
CREATE TRIGGER pick_handler_no_delete BEFORE DELETE ON pick_handler_control
BEGIN SELECT RAISE(ABORT, 'pick handler control is permanent'); END;
INSERT INTO pick_handler_control(id) VALUES (1);
CREATE TRIGGER pick_handler_control_no_replace BEFORE INSERT ON pick_handler_control
WHEN EXISTS (SELECT 1 FROM pick_handler_control)
BEGIN SELECT RAISE(ABORT, 'pick handler control already exists'); END;

ALTER TABLE obligations ADD COLUMN allow_reroute INTEGER NOT NULL DEFAULT 1 CHECK (allow_reroute IN (0,1));
ALTER TABLE obligations ADD COLUMN allow_batch INTEGER NOT NULL DEFAULT 1 CHECK (allow_batch IN (0,1));
ALTER TABLE obligations ADD COLUMN require_message_id INTEGER NOT NULL DEFAULT 0 CHECK (require_message_id IN (0,1));
ALTER TABLE obligations ADD COLUMN handler_next_try_at TEXT;
CREATE INDEX obligations_handler_due ON obligations(state, handler_next_try_at)
  WHERE kind IN ('pick-relay','pick-receipt');
CREATE TRIGGER obligations_handler_no_delete BEFORE DELETE ON obligations
WHEN OLD.kind IN ('pick-relay','pick-receipt')
BEGIN SELECT RAISE(ABORT, 'protected obligation is permanent'); END;
CREATE TRIGGER obligations_handler_positive_rowid AFTER INSERT ON obligations
WHEN NEW.kind IN ('pick-relay','pick-receipt') AND NEW.rowid < 1
BEGIN SELECT RAISE(ABORT, 'protected obligation requires positive rowid'); END;
CREATE TRIGGER obligations_handler_rowid_update BEFORE UPDATE ON obligations
WHEN (OLD.kind IN ('pick-relay','pick-receipt') AND OLD.rowid IS NOT NEW.rowid)
  OR (NEW.kind IN ('pick-relay','pick-receipt') AND NEW.rowid < 1)
BEGIN SELECT RAISE(ABORT, 'protected obligation requires immutable positive rowid'); END;
CREATE TRIGGER obligations_handler_no_replace BEFORE INSERT ON obligations
WHEN EXISTS (SELECT 1 FROM obligations WHERE kind IN ('pick-relay','pick-receipt')
  AND (id=NEW.id OR op=NEW.op OR (NEW.rowid>=1 AND rowid=NEW.rowid)))
BEGIN SELECT RAISE(ABORT, 'protected obligation identity already exists'); END;
CREATE TRIGGER obligations_handler_no_update_replace BEFORE UPDATE ON obligations
WHEN EXISTS (SELECT 1 FROM obligations WHERE rowid != OLD.rowid AND kind IN ('pick-relay','pick-receipt')
  AND (id=NEW.id OR op=NEW.op OR rowid=NEW.rowid))
BEGIN SELECT RAISE(ABORT, 'protected obligation identity already exists'); END;
CREATE TRIGGER obligations_handler_insert BEFORE INSERT ON obligations
WHEN NEW.kind IN ('pick-relay','pick-receipt') AND NEW.next_try_at != '9999-12-31T23:59:59.999Z'
  OR (NEW.kind = 'pick-relay' AND (NEW.allow_reroute != 0 OR NEW.allow_batch != 0 OR NEW.require_message_id != 1))
  OR (NEW.kind = 'pick-receipt' AND NEW.allow_batch != 0)
BEGIN SELECT RAISE(ABORT, 'protected obligation requires sentinel and policy'); END;
CREATE TRIGGER obligations_handler_update BEFORE UPDATE ON obligations
WHEN (NEW.kind IN ('pick-relay','pick-receipt') AND NEW.next_try_at != '9999-12-31T23:59:59.999Z')
  OR (OLD.kind IN ('pick-relay','pick-receipt') AND NEW.kind IS NOT OLD.kind)
  OR (NEW.kind = 'pick-relay' AND (NEW.allow_reroute != 0 OR NEW.allow_batch != 0 OR NEW.require_message_id != 1))
  OR (NEW.kind = 'pick-receipt' AND NEW.allow_batch != 0)
BEGIN SELECT RAISE(ABORT, 'protected obligation kind, sentinel and policy are fixed'); END;
`;

// Optional immutable metadata. Older readers can ignore the table safely.
const V8 = `
CREATE TABLE decision_cujgel (
  decision_id TEXT PRIMARY KEY REFERENCES decisions(id),
  body_json TEXT NOT NULL CHECK(json_valid(body_json))
) WITHOUT ROWID;
CREATE TRIGGER decision_cujgel_no_update BEFORE UPDATE ON decision_cujgel
BEGIN SELECT RAISE(ABORT, 'Cujgel snapshot is immutable'); END;
CREATE TRIGGER decision_cujgel_no_delete BEFORE DELETE ON decision_cujgel
BEGIN SELECT RAISE(ABORT, 'Cujgel snapshot is permanent'); END;
CREATE TRIGGER decision_cujgel_no_replace BEFORE INSERT ON decision_cujgel
WHEN EXISTS(SELECT 1 FROM decision_cujgel WHERE decision_id=NEW.decision_id)
BEGIN SELECT RAISE(ABORT, 'Cujgel snapshot already exists'); END;
`;

const V9 = `
CREATE TABLE script_receipt_confirmations (
  decision_id TEXT PRIMARY KEY REFERENCES decisions(id),
  script_path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  receipt_id TEXT UNIQUE,
  reported_at TEXT,
  CHECK ((receipt_id IS NULL) = (reported_at IS NULL))
);
CREATE INDEX script_receipt_artifact ON script_receipt_confirmations(script_path, sha256);
-- Existing cards work with prior readers until the new card contract is used.
CREATE TRIGGER script_receipt_reader_fence AFTER INSERT ON script_receipt_confirmations
BEGIN
  UPDATE schema_meta SET value = MAX(value, 9) WHERE key = 'min_reader_version';
END;
-- An older writer already running when the fence rose cannot reopen a completed click.
CREATE TRIGGER script_receipt_closed BEFORE UPDATE OF state, display_reason ON cards
WHEN (NEW.state <> 'closed' OR NEW.display_reason IS NOT NULL)
  AND EXISTS (SELECT 1 FROM decisions d JOIN script_receipt_confirmations r ON r.decision_id = d.id
    WHERE d.task_id = OLD.task_id AND r.receipt_id IS NOT NULL)
BEGIN SELECT RAISE(IGNORE); END;
`;

// Signed relay picks (bead mk-sla01.16). Expand-only: `picks.surface` keeps its three stored values, and a pick mk signed on
// their Mac and Claude Code relayed is stored as surface 'cli' with exactly one row here. Readers expose that pick's surface as
// "claude-code". The row is written in the pick's own transaction, so a pick_id is "seen" if and only if the pick exists, and the
// verified bytes it was signed over stay with the pick. A reader that predates this table still sees an ordinary pick by mk.
// WITHOUT ROWID: the table has no hidden rowid, so an INSERT OR REPLACE has only the two identities below to collide on, and
// the no_replace trigger refuses both before SQLite can delete the earlier row without firing the DELETE trigger.
const V10 = `
CREATE TABLE relay_picks (
  pick_id TEXT PRIMARY KEY REFERENCES picks(pick_id),
  decision_id TEXT NOT NULL UNIQUE REFERENCES picks(decision_id),
  card_key TEXT NOT NULL,
  signer_fingerprint TEXT NOT NULL,
  signer_identity TEXT NOT NULL,
  namespace TEXT NOT NULL,
  session_id TEXT NOT NULL,
  host TEXT NOT NULL,
  signed_at TEXT NOT NULL,
  verified_at TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  payload_b64 TEXT NOT NULL,
  signature_b64 TEXT NOT NULL,
  trust_path TEXT NOT NULL,
  trust_sha256 TEXT NOT NULL
) WITHOUT ROWID;
CREATE TRIGGER relay_picks_match_pick BEFORE INSERT ON relay_picks
WHEN NOT EXISTS (SELECT 1 FROM picks p WHERE p.pick_id = NEW.pick_id AND p.decision_id = NEW.decision_id AND p."by" = 'mk' AND p.surface = 'cli')
BEGIN SELECT RAISE(ABORT, 'a relay record needs mk''s pick on the same decision'); END;
-- INSERT OR REPLACE would delete the earlier row without firing the DELETE trigger: refuse any insert that reuses an identity.
CREATE TRIGGER relay_picks_no_replace BEFORE INSERT ON relay_picks
WHEN EXISTS (SELECT 1 FROM relay_picks WHERE pick_id = NEW.pick_id OR decision_id = NEW.decision_id)
BEGIN SELECT RAISE(ABORT, 'relay evidence already exists'); END;
CREATE TRIGGER relay_picks_immutable BEFORE UPDATE ON relay_picks
BEGIN SELECT RAISE(ABORT, 'relay evidence is immutable'); END;
CREATE TRIGGER relay_picks_permanent BEFORE DELETE ON relay_picks
BEGIN SELECT RAISE(ABORT, 'relay evidence is permanent'); END;
`;

export const MIGRATIONS: readonly Migration[] = [
  { version: 1, sql: V1 },
  { version: 2, sql: V2 },
  { version: 3, minReaderVersion: 3, sql: V3 },
  { version: 4, sql: V4 },
  { version: 5, sql: V5 },
  { version: 6, sql: V6 },
  { version: 7, sql: V7 },
  { version: 8, sql: V8 },
  { version: 9, sql: V9 },
  { version: 10, sql: V10 },
];

const META = `CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL)`;

export interface SchemaState {
  schemaVersion: number;
  minReaderVersion: number;
}

export function readSchemaState(db: Database.Database): SchemaState {
  const exists = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_meta'")
    .get();
  if (!exists) return { schemaVersion: 0, minReaderVersion: 0 };
  const rows = db.prepare("SELECT key, value FROM schema_meta").all() as {
    key: string;
    value: number;
  }[];
  const get = (k: string) => rows.find((r) => r.key === k)?.value ?? 0;
  return { schemaVersion: get("schema_version"), minReaderVersion: get("min_reader_version") };
}

export interface MigrateOptions {
  codeVersion?: number;
  migrations?: readonly Migration[];
  /** Receives the one-line outcome (`bb.log`). */
  log?: { info(msg: string): void };
  /** Clock for the backup file name and migration_log.at. */
  now?: () => Date;
  /** Test-only seams (see BackupTestSeams). */
  test?: BackupTestSeams;
}

/**
 * Bring the database up to this code's schema. Throws SchemaTooNewError when the database
 * demands a newer reader than this code (before anything is written), QuiesceRequiredError when
 * another connection holds the file, and BackupNotVerifiedError when the pre-migration backup
 * fails any check. When a migration is pending, the DDL runs in one IMMEDIATE transaction while
 * this connection holds the file exclusively, after a verified backup of a schema 1+ database.
 */
export function migrate(db: Database.Database, opts: MigrateOptions = {}): SchemaState {
  const codeVersion = opts.codeVersion ?? CODE_VERSION;
  const migrations = [...(opts.migrations ?? MIGRATIONS)].sort((a, b) => a.version - b.version);
  const clock = opts.now ?? (() => new Date());
  const hook = opts.test?.hook ?? (() => {});

  const pre = readSchemaState(db);
  if (pre.minReaderVersion > codeVersion) throw new SchemaTooNewError(pre.minReaderVersion, codeVersion);
  const pending = migrations.some((m) => m.version > pre.schemaVersion && m.version <= codeVersion);

  const run = (backup: BackupResult | null): SchemaState =>
    db
      .transaction((): SchemaState => {
        db.exec(META);
        const state = readSchemaState(db);
        if (state.minReaderVersion > codeVersion) {
          throw new SchemaTooNewError(state.minReaderVersion, codeVersion);
        }
        let { schemaVersion, minReaderVersion } = state;
        const applied: number[] = [];
        for (const m of migrations) {
          if (m.version <= schemaVersion || m.version > codeVersion) continue;
          db.exec(m.sql);
          applied.push(m.version);
          schemaVersion = m.version;
          minReaderVersion = Math.max(minReaderVersion, m.minReaderVersion ?? 0);
        }
        const hasLog = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='migration_log'").get();
        if (hasLog) {
          const ins = db.prepare(
            "INSERT INTO migration_log(version, at, backup_path, digest, table_counts_json) VALUES (?, ?, ?, ?, ?)",
          );
          for (const v of applied.filter((v) => v >= 3)) {
            ins.run(v, clock().toISOString(), backup?.path ?? null, backup?.digest ?? null, backup ? JSON.stringify(backup.tableCounts) : null);
          }
        }
        const put = db.prepare(
          "INSERT INTO schema_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        );
        put.run("schema_version", schemaVersion);
        put.run("min_reader_version", minReaderVersion);
        hook("ddl-applied", {});
        return { schemaVersion, minReaderVersion };
      })
      // IMMEDIATE takes the write lock up front so two instances cannot both migrate.
      .immediate();

  if (!pending) return run(null);

  const hold = opts.test?.skipHold ? null : acquireHold(db);
  try {
    const backup = pre.schemaVersion >= 1 ? backupBeforeMigrate(db, { now: clock, test: opts.test }) : null;
    const state = run(backup);
    hook("committed", {});
    opts.log?.info(
      backup
        ? `autarch: schema ${pre.schemaVersion} → ${state.schemaVersion}; backup ${backup.path} verified (integrity ok, digest ${backup.digest.slice(0, 12)}, ${backup.tables} tables, ${backup.rows} rows)`
        : `autarch: schema ${pre.schemaVersion} → ${state.schemaVersion}; no backup (fresh database)`,
    );
    return state;
  } finally {
    releaseHold(db, hold);
  }
}
