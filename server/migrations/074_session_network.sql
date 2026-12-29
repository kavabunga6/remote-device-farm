-- Display state belongs to this lease, never to its saved disk or a later launch.
-- proxy_view contains only an encrypted preset label/id or a manual address,
-- port and authentication flag. No credentials or reusable proxy configurations.
CREATE TABLE IF NOT EXISTS session_network (
  session_id uuid PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  proxy_view text CHECK (proxy_view IS NULL OR proxy_view LIKE 'enc:v1:%'),
  conditions jsonb CHECK (conditions IS NULL OR jsonb_typeof(conditions) = 'object')
);
