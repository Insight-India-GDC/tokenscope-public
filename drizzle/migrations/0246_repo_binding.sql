-- 0246: a repository's binding to a project, by fingerprint (issues 1110 and 1119).
--
-- repo_project_map already holds "this repository belongs to this project from effective_from until effective_to"; nothing wrote it.
-- It is now THE binding: effective_from is the exact instant it was bound (bound_at) and effective_to the exact instant it was
-- removed (unbound_at), NULL while it stands. Auto-classification (1119) places new work from effective_from; the By repository
-- line on the project page (1110) reads whole UTC months from the two instants.
--
--   repo_fingerprint  SHA-256 hex of lower-cased "host/owner/name" (scheme, user, port and ".git" removed), so SSH and HTTPS
--                     remotes, a billing row and a plugin all give the same value. repo_full_name keeps the readable
--                     "owner/name", stored only because a person bound it.
--   bound_by          the teammate who bound it; unbound_by the one who removed it.
--
-- One live binding per repository, across projects: the partial unique index. Rows made before this migration have no bound_by
-- and, for GitHub, get their fingerprint here. Safe to run again.
ALTER TABLE repo_project_map ADD COLUMN IF NOT EXISTS repo_fingerprint TEXT;
ALTER TABLE repo_project_map ADD COLUMN IF NOT EXISTS bound_by UUID REFERENCES teammate(id);
ALTER TABLE repo_project_map ADD COLUMN IF NOT EXISTS unbound_by UUID REFERENCES teammate(id);

-- Same normalisation as shared/projects/repo-fingerprint.ts (parseRepoRef): trim, drop trailing slashes, drop a trailing ".git",
-- lower-case, then SHA-256 of "github.com/<owner>/<name>". Only an exact owner/name is hashed.
UPDATE repo_project_map
   SET repo_fingerprint = encode(sha256(convert_to('github.com/' ||
         lower(regexp_replace(regexp_replace(btrim(repo_full_name), '/+$', ''), '\.git$', '', 'i')), 'UTF8')), 'hex')
 WHERE repo_fingerprint IS NULL
   AND lower(repo_provider) = 'github'
   AND regexp_replace(regexp_replace(btrim(repo_full_name), '/+$', ''), '\.git$', '', 'i') ~ '^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$';

-- Two live rows for one fingerprint would be two homes for one repository. Each live duplicate is closed at the start of its
-- immediate successor (by effective_from, then id), so the history is a chain and never overlaps; the newest stays live.
WITH chain AS (
  SELECT id, lead(effective_from) OVER (PARTITION BY repo_fingerprint ORDER BY effective_from, id) AS next_from
    FROM repo_project_map
   WHERE repo_fingerprint IS NOT NULL AND effective_to IS NULL
)
UPDATE repo_project_map m
   SET effective_to = chain.next_from
  FROM chain
 WHERE m.id = chain.id AND chain.next_from IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS repo_project_map_live_fingerprint_uidx
  ON repo_project_map (repo_fingerprint)
  WHERE repo_fingerprint IS NOT NULL AND effective_to IS NULL;

CREATE INDEX IF NOT EXISTS repo_project_map_project_idx ON repo_project_map (project_id, effective_from);

COMMENT ON COLUMN repo_project_map.repo_fingerprint IS
  'SHA-256 hex of lower-cased host/owner/name. A live row (effective_to IS NULL) is the one binding of that repository.';
COMMENT ON COLUMN repo_project_map.effective_from IS 'The exact instant the repository was bound to the project (bound_at).';
COMMENT ON COLUMN repo_project_map.effective_to IS 'The exact instant the binding was removed (unbound_at); NULL while it stands.';
