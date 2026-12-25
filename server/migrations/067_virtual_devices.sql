-- A device outlives queue retention, session deletion and the agent connection.
CREATE TABLE virtual_devices (
  id uuid PRIMARY KEY,
  owner_user_id uuid NOT NULL REFERENCES users(id),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
  profile_id text NOT NULL REFERENCES profiles(id),
  host_id text REFERENCES hosts(id),
  launch_options jsonb NOT NULL DEFAULT '{}',
  pinned_image text CHECK (pinned_image IS NULL OR
    (host_id IS NOT NULL AND pinned_image ~ '/rdf-emulator@sha256:[0-9a-f]{64}$')),
  request_id uuid UNIQUE,
  create_key text,
  deleting boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_user_id,create_key)
);
CREATE INDEX virtual_devices_profile ON virtual_devices(profile_id);
CREATE INDEX virtual_devices_host ON virtual_devices(host_id);
-- Do not infer persistence from an HTTP payload or an untrusted label.
ALTER TABLE queue_entries ADD COLUMN virtual_device_id uuid REFERENCES virtual_devices(id) ON DELETE SET NULL;
ALTER TABLE queue_entries ADD COLUMN device_start_key text;
CREATE INDEX queue_virtual_device ON queue_entries(virtual_device_id) WHERE virtual_device_id IS NOT NULL;

-- This receipt covers both the normal start reply and heartbeat recovery.
-- Keep it separate to avoid inverting device/session row lock order during stop.
CREATE TABLE virtual_device_boots (
  device_id uuid PRIMARY KEY REFERENCES virtual_devices(id) ON DELETE CASCADE,
  booted boolean NOT NULL DEFAULT false,
  failed_request uuid
);
CREATE FUNCTION remember_virtual_boot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state='running' THEN
    INSERT INTO virtual_device_boots(device_id,booted)
      SELECT id,true FROM virtual_devices WHERE request_id=NEW.id AND pinned_image IS NOT NULL
      ON CONFLICT (device_id) DO UPDATE SET booted=true;
  ELSIF NEW.error IS NOT NULL THEN
    INSERT INTO virtual_device_boots(device_id,failed_request)
      SELECT id,NEW.id FROM virtual_devices WHERE request_id=NEW.id
      ON CONFLICT (device_id) DO UPDATE SET failed_request=EXCLUDED.failed_request;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER virtual_boot AFTER UPDATE OF state ON sessions
  FOR EACH ROW WHEN (NEW.state IN ('running','stopping','failed') AND OLD.state='starting') EXECUTE FUNCTION remember_virtual_boot();

-- Name, recommendation and the current registry tag may change. The AVD's
-- geometry, system image family and storage layout must stay compatible.
CREATE FUNCTION protect_disk_profile() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.android_version,NEW.device_type,NEW.device_model,NEW.resolution,NEW.abi,
      NEW.guest_memory_mb,NEW.guest_cores,NEW.memory_mb,NEW.cpu,NEW.disk_gb,NEW.sdcard_gb,
      NEW.container_env,NEW.docker_options,NEW.emulator_params,NEW.removed_at)
    IS DISTINCT FROM
     (OLD.android_version,OLD.device_type,OLD.device_model,OLD.resolution,OLD.abi,
      OLD.guest_memory_mb,OLD.guest_cores,OLD.memory_mb,OLD.cpu,OLD.disk_gb,OLD.sdcard_gb,
      OLD.container_env,OLD.docker_options,OLD.emulator_params,OLD.removed_at)
    AND EXISTS(SELECT 1 FROM virtual_devices WHERE profile_id=OLD.id AND pinned_image IS NOT NULL)
  THEN RAISE EXCEPTION 'persistent_profile_in_use' USING ERRCODE='55006';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER protect_disk_profile BEFORE UPDATE ON profiles FOR EACH ROW EXECUTE FUNCTION protect_disk_profile();

CREATE FUNCTION protect_disk_registry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.mode,NEW.builtin_address) IS DISTINCT FROM (OLD.mode,OLD.builtin_address)
    AND EXISTS(SELECT 1 FROM virtual_devices WHERE pinned_image IS NOT NULL)
  THEN RAISE EXCEPTION 'persistent_profile_in_use' USING ERRCODE='55006';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER protect_disk_registry BEFORE UPDATE ON registry_settings FOR EACH ROW EXECUTE FUNCTION protect_disk_registry();

-- Applies to UI stop, owner deletion, timeout, failed launch and agent cleanup.
CREATE FUNCTION revoke_stopped_adb() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM adb_port_access WHERE session_id=NEW.id;
  DELETE FROM adb_access_tokens WHERE session_id=NEW.id;
  RETURN NEW;
END $$;
CREATE TRIGGER revoke_stopped_adb AFTER UPDATE OF state ON sessions
  FOR EACH ROW WHEN (NEW.state NOT IN ('starting','running') AND OLD.state IN ('starting','running'))
  EXECUTE FUNCTION revoke_stopped_adb();
