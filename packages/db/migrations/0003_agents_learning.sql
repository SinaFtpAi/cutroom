-- 0003: agent runs and usage, feedback, issues, proposals, the judge, golden
-- items and notifications (plan/architecture.md sections 11, 14 and 16;
-- P9.02c). Conventions: 0001.

CREATE TABLE agent_runs (
  id uuid PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES jobs (id),
  role text NOT NULL CHECK (role IN ('station', 'judge', 'learning', 'triage')),
  -- Built-in adapter names or an agent extension's name, so no CHECK here.
  adapter text NOT NULL,
  model text NOT NULL,
  -- Account name only; credentials never reach the database.
  account text NOT NULL,
  station_id uuid REFERENCES stations (id),
  input_bundle_sha256 text NOT NULL CHECK (input_bundle_sha256 ~ '^[0-9a-f]{64}$'),
  output_version_id uuid REFERENCES edit_versions (id),
  tokens_in bigint CHECK (tokens_in >= 0),
  tokens_out bigint CHECK (tokens_out >= 0),
  seconds double precision CHECK (seconds >= 0),
  -- Null while the run is in progress.
  outcome text CHECK (outcome IN ('changed', 'no-change', 'failed')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agent_runs_job_id_idx ON agent_runs (job_id);
CREATE INDEX agent_runs_station_id_idx ON agent_runs (station_id);
CREATE INDEX agent_runs_output_version_id_idx ON agent_runs (output_version_id);

ALTER TABLE actions
  ADD CONSTRAINT actions_agent_run_id_fkey
  FOREIGN KEY (agent_run_id) REFERENCES agent_runs (id);

-- The latest sampled usage window per account, provider and window kind
-- (P12.04). "window" and "limit" are SQL keywords, so they stay quoted.
CREATE TABLE agent_usage (
  account text NOT NULL,
  provider text NOT NULL,
  "window" text NOT NULL CHECK ("window" IN ('5h', 'day', 'week')),
  used double precision NOT NULL CHECK (used >= 0),
  "limit" double precision NOT NULL CHECK ("limit" >= 0),
  resets_at timestamptz NOT NULL,
  sampled_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account, provider, "window")
);

-- Feedback on station outputs (F-67, P13.01); the same shape as a line of
-- <workspace>/.cutwright/feedback.jsonl in standalone mode. The id is the
-- event id, so a sync push of the same event is idempotent (P9.12).
CREATE TABLE feedback_events (
  id uuid PRIMARY KEY,
  edit_id uuid REFERENCES edits (id),
  format_id uuid REFERENCES formats (id),
  station text
    CHECK (station IN ('script', 'takes', 'rough-cut', 'look', 'captions', 'graphics-sound', 'final')),
  kind text NOT NULL CHECK (kind IN ('note', 'direct-change', 'redo', 'approve')),
  author_id uuid REFERENCES users (id),
  -- {"start": frame, "end": frame} (end exclusive), or null for the whole station.
  "range" jsonb,
  topic text CHECK (topic IN ('cut', 'look', 'captions', 'graphics', 'sound', 'other')),
  text text NOT NULL DEFAULT '',
  response_diff jsonb,
  outcome text NOT NULL DEFAULT 'pending'
    CHECK (outcome IN ('approved-next', 'changed-again', 'pending')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX feedback_events_edit_id_idx ON feedback_events (edit_id);
CREATE INDEX feedback_events_format_id_created_at_idx ON feedback_events (format_id, created_at);
CREATE INDEX feedback_events_author_id_idx ON feedback_events (author_id);

-- Engine issues grouped by fingerprint (section 16, P13.03).
CREATE TABLE issues (
  id uuid PRIMARY KEY,
  fingerprint text NOT NULL UNIQUE CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  title text NOT NULL,
  code text,
  node_kind text,
  -- <creator>/<kind>.
  preset_family text,
  state text NOT NULL DEFAULT 'open'
    CHECK (state IN ('open', 'fix', 'wontfix', 'duplicate', 'needs-info', 'fixed', 'regressed')),
  count integer NOT NULL DEFAULT 1 CHECK (count >= 1),
  first_seen timestamptz NOT NULL DEFAULT now(),
  last_seen timestamptz NOT NULL DEFAULT now(),
  verdict_by uuid REFERENCES users (id),
  verdict_note text,
  fix_commit text,
  fix_test text,
  duplicate_of uuid REFERENCES issues (id),
  CHECK (last_seen >= first_seen),
  CHECK ((state = 'duplicate') = (duplicate_of IS NOT NULL))
);
CREATE INDEX issues_verdict_by_idx ON issues (verdict_by);
CREATE INDEX issues_duplicate_of_idx ON issues (duplicate_of);

-- One issue event (section 16). The id is the event id, so a sync push of
-- the same event is idempotent (P9.12).
CREATE TABLE issue_events (
  id uuid PRIMARY KEY,
  issue_id uuid NOT NULL REFERENCES issues (id),
  source text NOT NULL CHECK (source IN ('run', 'qa', 'judge', 'agent', 'person', 'sync')),
  kind text NOT NULL,
  edit_id uuid REFERENCES edits (id),
  run_id uuid REFERENCES runs (id),
  frame integer CHECK (frame >= 0),
  still_media text REFERENCES media_objects (sha256),
  text text NOT NULL,
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX issue_events_issue_id_at_idx ON issue_events (issue_id, at);
CREATE INDEX issue_events_edit_id_idx ON issue_events (edit_id);
CREATE INDEX issue_events_run_id_idx ON issue_events (run_id);
CREATE INDEX issue_events_still_media_idx ON issue_events (still_media);

-- Proposed changes from the learning and engine loops (P13.05, P13.08).
CREATE TABLE proposals (
  id uuid PRIMARY KEY,
  format_id uuid REFERENCES formats (id),
  kind text NOT NULL
    CHECK (kind IN ('preset', 'playbook', 'golden', 'skill', 'judge-rubric', 'block-request', 'engine-issue')),
  title text NOT NULL,
  -- A structured change, or {"diff": "<unified diff>"} for text changes.
  change jsonb NOT NULL,
  -- feedback_events or issue_events ids the proposal rests on.
  evidence_event_ids uuid[] NOT NULL DEFAULT '{}',
  state text NOT NULL DEFAULT 'draft'
    CHECK (state IN ('draft', 'evaluating', 'ready', 'approved', 'rejected', 'changes')),
  decided_by uuid REFERENCES users (id),
  decided_note text,
  -- The format version an approved proposal created.
  format_version_id uuid REFERENCES format_versions (id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX proposals_format_id_idx ON proposals (format_id);
CREATE INDEX proposals_decided_by_idx ON proposals (decided_by);
CREATE INDEX proposals_format_version_id_idx ON proposals (format_version_id);

ALTER TABLE format_versions
  ADD CONSTRAINT format_versions_proposal_id_fkey
  FOREIGN KEY (proposal_id) REFERENCES proposals (id);

-- Replay results of a proposal against past edits (P13.06).
CREATE TABLE proposal_evals (
  id uuid PRIMARY KEY,
  proposal_id uuid NOT NULL REFERENCES proposals (id) ON DELETE CASCADE,
  edit_id uuid NOT NULL REFERENCES edits (id),
  station text NOT NULL
    CHECK (station IN ('script', 'takes', 'rough-cut', 'look', 'captions', 'graphics-sound', 'final')),
  metric text NOT NULL,
  baseline double precision,
  candidate double precision,
  judge_preference text CHECK (judge_preference IN ('baseline', 'candidate', 'tie'))
);
CREATE INDEX proposal_evals_proposal_id_idx ON proposal_evals (proposal_id);
CREATE INDEX proposal_evals_edit_id_idx ON proposal_evals (edit_id);

CREATE TABLE judge_scores (
  id uuid PRIMARY KEY,
  station_id uuid NOT NULL REFERENCES stations (id),
  version_id uuid NOT NULL REFERENCES edit_versions (id),
  rubric_version text NOT NULL,
  score double precision NOT NULL,
  problems jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- Null until a person decides the station.
  agreed_with_approver boolean,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX judge_scores_station_id_idx ON judge_scores (station_id);
CREATE INDEX judge_scores_version_id_idx ON judge_scores (version_id);

-- Edits a format keeps as worked examples (P13).
CREATE TABLE golden_items (
  id uuid PRIMARY KEY,
  format_id uuid NOT NULL REFERENCES formats (id),
  edit_id uuid NOT NULL REFERENCES edits (id),
  why text NOT NULL,
  added_by uuid NOT NULL REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz
);
CREATE INDEX golden_items_format_id_idx ON golden_items (format_id);
CREATE INDEX golden_items_edit_id_idx ON golden_items (edit_id);
CREATE INDEX golden_items_added_by_idx ON golden_items (added_by);

CREATE TABLE notifications (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind text NOT NULL,
  -- What the notification points at, for example 'station:<id>'.
  ref text,
  text text NOT NULL,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notifications_user_id_created_at_idx ON notifications (user_id, created_at);
