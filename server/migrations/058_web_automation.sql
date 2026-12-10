ALTER TABLE sessions DROP CONSTRAINT sessions_device_kind_check;
ALTER TABLE sessions ADD CONSTRAINT sessions_device_kind_check
  CHECK (device_kind IN ('emulator','usb-android','browser','ios-simulator'));

-- Provider-local resource identifiers may coincide on the same host.
DROP INDEX sessions_active_device_idx;
CREATE UNIQUE INDEX sessions_active_device_idx ON sessions(host_id, device_kind, device_id)
  WHERE device_id IS NOT NULL AND state IN ('starting','running','stopping');

-- Stable policy targets, excluded from enabled emulator profile pickers.
INSERT INTO profiles(id,name,android_version,image,cpu,memory_mb,disk_gb,enabled) VALUES
  ('device-browser','WebDriver','device','',1,1,1,false),
  ('device-ios-simulator','iOS Simulator','device','',1,1,1,false)
ON CONFLICT (id) DO NOTHING;

-- Resource leases do not consume registry images. Keep all image-backed checks intact.
CREATE OR REPLACE FUNCTION rdf_assert_image_available() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE image_ref text;
BEGIN
  IF TG_TABLE_NAME='profiles' THEN
    IF NOT NEW.enabled OR NEW.removed_at IS NOT NULL THEN RETURN NEW; END IF;
    image_ref := NEW.image;
  ELSIF TG_TABLE_NAME='sessions' THEN
    IF NEW.device_kind IN ('usb-android','browser','ios-simulator')
       AND COALESCE(NEW.launch_image,'')='' THEN RETURN NEW; END IF;
    IF TG_OP='UPDATE' AND NEW.launch_image IS NOT DISTINCT FROM OLD.launch_image AND OLD.state IN ('starting','running') THEN RETURN NEW; END IF;
    IF NEW.state NOT IN ('starting','running') THEN RETURN NEW; END IF;
    image_ref := NEW.launch_image;
  ELSIF TG_TABLE_NAME='queue_entries' THEN
    IF NEW.state <> 'waiting' THEN RETURN NEW; END IF;
    SELECT image INTO image_ref FROM profiles WHERE id=NEW.profile_id;
  ELSE
    IF NEW.state NOT IN ('queued','pulling') THEN RETURN NEW; END IF;
    image_ref := NEW.image;
  END IF;
  IF EXISTS(SELECT 1 FROM image_cleanup_jobs WHERE scope='registry' AND state IN ('queued','running'))
     AND current_setting('rdf.image_maintenance',true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'image_maintenance' USING ERRCODE='55006';
  END IF;
  IF EXISTS(SELECT 1 FROM image_removals WHERE
    image_ref=ANY(refs) OR (image_ref ~ '(^|/)rdf-emulator[:@]' AND split_part(image_ref,'@',2)=digest)) THEN
    RAISE EXCEPTION 'image_removed' USING ERRCODE='55006';
  END IF;
  RETURN NEW;
END $$;
