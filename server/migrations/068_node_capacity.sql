-- Keep all policy settings and occupied host_slots during rolling upgrades.
ALTER TABLE hosts DROP CONSTRAINT hosts_manual_slots_check,
  ADD CONSTRAINT hosts_manual_slots_check CHECK (manual_slots BETWEEN 0 AND 128);
