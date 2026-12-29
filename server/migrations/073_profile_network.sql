-- Deleting a preset keeps the profile isolated and offline. No endpoint or
-- credential is ever copied to the profile, session or virtual device.
ALTER TABLE profiles
  ADD COLUMN IF NOT EXISTS default_proxy_only boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS default_proxy_id uuid REFERENCES android_proxy_presets(id) ON DELETE SET NULL;
ALTER TABLE profiles ADD CONSTRAINT profile_proxy_needs_isolation
  CHECK (default_proxy_id IS NULL OR default_proxy_only);
CREATE INDEX IF NOT EXISTS profile_proxy_reference ON profiles(default_proxy_id)
  WHERE default_proxy_id IS NOT NULL;

-- Keep the original API selection separate from a resolved profile default.
-- An idempotent retry must not be reinterpreted after a profile edit.
-- NULL identifies old requests, which normalized explicit false to omission.
ALTER TABLE virtual_devices ADD COLUMN initial_network text
  CHECK (initial_network IN ('direct', 'isolated', 'inherit'));
ALTER TABLE queue_entries ADD COLUMN initial_network text
  CHECK (initial_network IN ('direct', 'isolated', 'inherit'));
