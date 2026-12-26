-- Optional, advisory measurements. No data backfill or changes to existing volumes.
ALTER TABLE virtual_devices ADD COLUMN disk_usage jsonb;
