-- Compare the short and fully qualified forms of Docker Hub names.
-- Keep the original value in the profile and in the Docker request.
CREATE FUNCTION rdf_cache_tag_key(ref text) RETURNS text
  LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT regexp_replace(regexp_replace(split_part(ref,'@',1), '^(index\.)?docker\.io/', '', 'i'),
    '^library/([^/]+)$', '\1')
$$;

CREATE FUNCTION rdf_guard_cache_tag() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.removed_at IS NOT NULL OR NEW.image='' THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' AND NEW.image IS NOT DISTINCT FROM OLD.image AND OLD.removed_at IS NULL THEN
    RETURN NEW;
  END IF;

  -- Pair with the short FOR UPDATE lock taken when a cleanup job is queued.
  -- Earlier changes are visible to the worker's dependency recheck. Later
  -- changes see the job, without holding a table lock through Docker I/O.
  PERFORM id FROM image_cleanup_policy WHERE id FOR SHARE;
  IF EXISTS (
    SELECT 1 FROM image_cleanup_jobs
    WHERE scope='cache' AND state IN ('queued','running') AND payload->>'action'='untag'
      AND rdf_cache_tag_key(payload->>'tag')=rdf_cache_tag_key(NEW.image)
  ) THEN
    RAISE EXCEPTION 'image_maintenance' USING ERRCODE='55006';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER profiles_cache_tag_guard BEFORE INSERT OR UPDATE OF image,removed_at
  ON profiles FOR EACH ROW EXECUTE FUNCTION rdf_guard_cache_tag();
