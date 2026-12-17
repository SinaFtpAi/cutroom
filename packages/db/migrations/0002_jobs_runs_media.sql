-- 0002: the job queue, run state, the media store and uploads
-- (plan/architecture.md sections 11 and 13; P9.02b). Conventions: 0001.

CREATE TABLE jobs (
  id uuid PRIMARY KEY,
  pool text NOT NULL CHECK (pool IN ('heavy', 'render', 'light', 'agent')),
  -- Node kind or job kind, for example 'transcribe' or 'agent-station'.
  kind text NOT NULL,
  edit_id uuid REFERENCES edits (id),
  project_id uuid REFERENCES projects (id),
  -- The project priority as a rank (PROJECT_PRIORITY_RANK in @cutwright/db:
  -- urgent 3, high 2, normal 1, low 0), so the claim query's
  -- ORDER BY priority DESC sorts by urgency, not by spelling.
  priority smallint NOT NULL DEFAULT 1 CHECK (priority BETWEEN 0 AND 3),
  deadline timestamptz,
  -- Background jobs run only when no other job waits in the pool.
  background boolean NOT NULL DEFAULT false,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  state text NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued', 'leased', 'done', 'failed', 'cancelled')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  lease_owner text,
  lease_expires_at timestamptz,
  not_before timestamptz NOT NULL DEFAULT now(),
  eta_seconds integer CHECK (eta_seconds >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  -- A leased job always has an owner and an expiry; no other state has one.
  CHECK ((state = 'leased') = (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL))
);
-- The claim query (section 13) filters on pool, state and not_before.
CREATE INDEX jobs_pool_state_not_before_idx ON jobs (pool, state, not_before);
-- Expired-lease sweeps read only leased rows.
CREATE INDEX jobs_leased_expiry_idx ON jobs (lease_expires_at) WHERE state = 'leased';
CREATE INDEX jobs_edit_id_idx ON jobs (edit_id);
CREATE INDEX jobs_project_id_idx ON jobs (project_id);

-- The server copy of the run state of section 8.
CREATE TABLE runs (
  id uuid PRIMARY KEY,
  edit_id uuid NOT NULL REFERENCES edits (id),
  edit_version_id uuid REFERENCES edit_versions (id),
  job_id uuid REFERENCES jobs (id),
  plan_hash text NOT NULL CHECK (plan_hash ~ '^[0-9a-f]{64}$'),
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz
);
CREATE INDEX runs_edit_id_started_at_idx ON runs (edit_id, started_at);
CREATE INDEX runs_edit_version_id_idx ON runs (edit_version_id);
CREATE INDEX runs_job_id_idx ON runs (job_id);

CREATE TABLE run_nodes (
  run_id uuid NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
  node_id text NOT NULL,
  kind text NOT NULL,
  -- The node statuses of section 8 (NodeStatus in @cutwright/core).
  status text NOT NULL
    CHECK (status IN ('pending', 'running', 'done', 'failed', 'waiting-human', 'skipped')),
  cache_hit boolean NOT NULL DEFAULT false,
  started_at timestamptz,
  ended_at timestamptz,
  peak_mb integer CHECK (peak_mb >= 0),
  PRIMARY KEY (run_id, node_id)
);

-- Content-addressed media (sha256/aa/bb/<hash> under media_root, P9.06).
CREATE TABLE media_objects (
  sha256 text PRIMARY KEY CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  bytes bigint NOT NULL CHECK (bytes >= 0),
  mime text NOT NULL,
  path text NOT NULL,
  ref_count integer NOT NULL DEFAULT 0 CHECK (ref_count >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Resumable tus uploads (P9.06).
CREATE TABLE uploads (
  id uuid PRIMARY KEY,
  edit_id uuid NOT NULL REFERENCES edits (id),
  user_id uuid NOT NULL REFERENCES users (id),
  tus_id text NOT NULL UNIQUE,
  bytes_expected bigint NOT NULL CHECK (bytes_expected >= 0),
  bytes_received bigint NOT NULL DEFAULT 0 CHECK (bytes_received >= 0),
  media_sha256 text REFERENCES media_objects (sha256),
  state text NOT NULL DEFAULT 'receiving'
    CHECK (state IN ('receiving', 'complete', 'failed', 'cancelled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (bytes_received <= bytes_expected),
  CHECK (state <> 'complete' OR media_sha256 IS NOT NULL)
);
CREATE INDEX uploads_edit_id_idx ON uploads (edit_id);
CREATE INDEX uploads_user_id_idx ON uploads (user_id);
CREATE INDEX uploads_media_sha256_idx ON uploads (media_sha256);

-- Render chunk cache index (F-97, section 8): one closed-GOP chunk per
-- frame range (end exclusive) and render profile.
CREATE TABLE render_chunks (
  edit_version_id uuid NOT NULL REFERENCES edit_versions (id),
  profile text NOT NULL,
  start_frame integer NOT NULL CHECK (start_frame >= 0),
  end_frame integer NOT NULL,
  inputs_sha256 text NOT NULL CHECK (inputs_sha256 ~ '^[0-9a-f]{64}$'),
  media_sha256 text NOT NULL REFERENCES media_objects (sha256),
  PRIMARY KEY (edit_version_id, profile, start_frame, end_frame),
  CHECK (end_frame > start_frame)
);
-- A chunk is reused across versions by the hash of its inputs.
CREATE INDEX render_chunks_inputs_sha256_profile_idx ON render_chunks (inputs_sha256, profile);
CREATE INDEX render_chunks_media_sha256_idx ON render_chunks (media_sha256);
