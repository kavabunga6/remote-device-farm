ALTER TABLE hosts ADD COLUMN ios_disk_reserve_gib integer NOT NULL DEFAULT 10 CHECK (ios_disk_reserve_gib BETWEEN 0 AND 1024);
