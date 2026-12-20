ALTER TABLE instance_attestation
  ADD COLUMN joiner_reread_from timestamptz NULL;

COMMENT ON COLUMN instance_attestation.joiner_reread_from IS
  'Earliest usage time of a read whose write failed. The joiner reads from here when it is older than the newest row, and clears it once a full read succeeds.';
