CREATE TABLE session_artifacts (
  id uuid PRIMARY KEY,
  session_id uuid NOT NULL,
  owner_user_id uuid NOT NULL REFERENCES users(id),
  kind text NOT NULL CHECK (kind IN ('video','screenshot','log','report','trace','har')),
  content_type text NOT NULL,
  filename text NOT NULL,
  size_bytes bigint NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  reserved_bytes bigint NOT NULL CHECK (reserved_bytes >= 0),
  sha256 text,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','ready','failed')),
  metadata jsonb NOT NULL DEFAULT '{}',
  failure_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  lease_until timestamptz NOT NULL DEFAULT now() + interval '2 minutes',
  deleting boolean NOT NULL DEFAULT false
);
CREATE INDEX session_artifacts_session ON session_artifacts(session_id,created_at);
CREATE INDEX session_artifacts_expiry ON session_artifacts(expires_at);
CREATE INDEX session_artifacts_owner ON session_artifacts(owner_user_id);
