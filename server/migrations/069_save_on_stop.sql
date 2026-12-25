-- Legacy clients keep their launch semantics. Only interactive clients request
-- a temporary disk that the owner can retain at the end of this run.
ALTER TABLE queue_entries ADD COLUMN save_on_stop boolean NOT NULL DEFAULT false;
ALTER TABLE sessions
  ADD COLUMN disk_mode text CHECK (disk_mode IN ('new','temporary','saved')),
  ADD COLUMN disk_action text CHECK (disk_action IN ('save','discard')),
  ADD CONSTRAINT disk_stop_decision CHECK (disk_action IS NULL OR (disk_mode IS NOT NULL AND state='stopping'));

-- The volume identity changes after a wipe. Late deletion retries must never
-- name a fresh volume, even when the owner restarts the same phone.
ALTER TABLE virtual_devices
  ADD COLUMN disk_id uuid UNIQUE,
  ADD COLUMN initial_host_id text,
  ADD COLUMN initial_persistent boolean NOT NULL DEFAULT false;
UPDATE virtual_devices SET initial_host_id=host_id,initial_persistent=pinned_image IS NOT NULL,
  disk_id=CASE WHEN pinned_image IS NOT NULL THEN id END;
UPDATE sessions s SET disk_mode='saved'
  FROM virtual_devices d WHERE d.request_id=s.id AND d.pinned_image IS NOT NULL;
ALTER TABLE virtual_devices ADD CONSTRAINT virtual_disk_identity
  CHECK ((disk_id IS NULL) = (pinned_image IS NULL));
