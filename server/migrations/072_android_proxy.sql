-- The only durable secret is an administrator's reusable preset. A queued
-- launch can retain an encrypted choice until allocation, expiry or cancellation.
CREATE TABLE IF NOT EXISTS android_proxy_presets (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 64),
  protocol text NOT NULL CHECK (protocol IN ('http','socks5')),
  endpoint text NOT NULL CHECK (endpoint LIKE 'enc:v1:%')
);
CREATE UNIQUE INDEX IF NOT EXISTS android_proxy_name ON android_proxy_presets(lower(name));
-- A missing gateway reply is neither a verified reset nor a configured route.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS proxy_status_known boolean NOT NULL DEFAULT false;
ALTER TABLE queue_entries ADD COLUMN IF NOT EXISTS android_proxy_secret text
  CHECK (android_proxy_secret IS NULL OR (android_proxy_secret LIKE 'enc:v1:%' AND launch_options @> '{"proxyOnly":true}'));

CREATE OR REPLACE FUNCTION clear_resolved_android_proxy() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.resolved_at IS NOT NULL OR NEW.state NOT IN ('waiting','assigned') THEN
    NEW.android_proxy_secret := NULL;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS android_proxy_lifetime ON queue_entries;
CREATE TRIGGER android_proxy_lifetime BEFORE INSERT OR UPDATE ON queue_entries
FOR EACH ROW WHEN (NEW.android_proxy_secret IS NOT NULL) EXECUTE FUNCTION clear_resolved_android_proxy();
