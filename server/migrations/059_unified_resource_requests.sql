ALTER TABLE queue_entries
  ADD COLUMN resource_kind text NOT NULL DEFAULT 'emulator'
    CHECK (resource_kind IN ('emulator','usb-android','browser','ios-simulator')),
  ADD COLUMN resource_selector jsonb NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(resource_selector) = 'object'),
  ADD COLUMN cancel_requested boolean NOT NULL DEFAULT false;

INSERT INTO profiles(id,name,android_version,image,cpu,memory_mb,disk_gb,enabled)
VALUES ('device-usb-android','USB Android device','device','',1,1,1,false),
       ('device-browser','WebDriver','device','',1,1,1,false),
       ('device-ios-simulator','iOS Simulator','device','',1,1,1,false)
ON CONFLICT (id) DO NOTHING;

-- Backend identifiers are opaque, including UUID-shaped IDs. Never interpret them as farm IDs.
CREATE TABLE webdriver_bindings (
  driver_id text PRIMARY KEY CHECK (length(driver_id) BETWEEN 1 AND 256 AND driver_id ~ '^[A-Za-z0-9_-]+$'),
  -- Keep the driver key as a tombstone so a late command can never bind to a reused backend ID.
  session_id uuid UNIQUE REFERENCES sessions(id) ON DELETE SET NULL,
  owner_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  managed_lease boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
