-- A successful receipt alone does not prove which runtime checks passed.
ALTER TABLE emulator_image_job_receipts
  ADD COLUMN verified_tag text,
  ADD COLUMN built_at timestamptz,
  ADD COLUMN validation jsonb;

UPDATE emulator_image_job_receipts AS receipt
   SET verified_tag = image.tag, built_at = image.built_at, validation = image.validation
  FROM emulator_images AS image
 WHERE receipt.state = 'done' AND receipt.repository = image.repository
   AND receipt.package = image.package AND receipt.digest = image.digest
   AND receipt.host_id = image.builder_host_id AND image.validation IS NOT NULL;

CREATE INDEX emulator_verified_builds ON emulator_image_job_receipts(repository,package,verified_tag,built_at DESC)
  WHERE state = 'done' AND validation IS NOT NULL;
