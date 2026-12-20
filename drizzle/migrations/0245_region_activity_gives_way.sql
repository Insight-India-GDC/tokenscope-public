-- 0245: a region's own Design, Review, Rework or Coordination tag gives way to the standard one (issue 1130).
--
-- Migration 0241 added those four standard activities unless a STANDARD one existed, and did not look at region tags. A region
-- that had made them before upgrading therefore listed each name twice. For every region activity_type whose
-- lower(btrim(label)) is one of the four names and for which an ACTIVE standard row of that name exists:
--   1. its use cases move to the standard activity, except one the standard activity already has under that name (global, or
--      the same region's): that one stays on the retired row, switched off;
--   2. the region row is retired (is_active = FALSE). Nothing is deleted.
-- Spend and stretches store the activity as text and every reader matches it by lower(), so nothing moves out of the activity.
-- Region tags with any other name are not touched. Safe to run again: a retired row no longer matches.

-- superseded_by marks the rows this migration retires, so the admin list hides only those; an ordinary inactive tag stays managed.
-- A region's own part mapping on a retired row is not carried over: the standard activity's part applies to every region.
ALTER TABLE activity_type ADD COLUMN IF NOT EXISTS superseded_by UUID REFERENCES activity_type(id);

WITH clash AS (
  SELECT r.id AS region_row, s.id AS standard_row
    FROM activity_type r
    JOIN activity_type s
      ON s.region_id IS NULL AND s.is_active = TRUE AND lower(s.label) = lower(btrim(r.label))
   WHERE r.region_id IS NOT NULL AND r.is_active = TRUE
     AND lower(btrim(r.label)) IN ('design', 'review', 'rework', 'coordination')
), movable AS (
  SELECT uc.id,
         c.standard_row,
         row_number() OVER (PARTITION BY c.standard_row, uc.region_id, lower(uc.label) ORDER BY uc.created_at, uc.id) AS rn
    FROM activity_use_case uc
    JOIN clash c ON c.region_row = uc.activity_type_id
   WHERE NOT EXISTS (
     SELECT 1 FROM activity_use_case x
      WHERE x.activity_type_id = c.standard_row
        AND lower(x.label) = lower(uc.label)
        AND ((x.is_active AND x.region_id IS NULL) OR x.region_id IS NOT DISTINCT FROM uc.region_id)
   )
)
UPDATE activity_use_case uc
   SET activity_type_id = m.standard_row
  FROM movable m
 WHERE uc.id = m.id AND m.rn = 1;

UPDATE activity_use_case uc
   SET is_active = FALSE
  FROM activity_type r
 WHERE uc.activity_type_id = r.id
   AND r.region_id IS NOT NULL AND r.is_active = TRUE
   AND lower(btrim(r.label)) IN ('design', 'review', 'rework', 'coordination')
   AND EXISTS (SELECT 1 FROM activity_type s
                WHERE s.region_id IS NULL AND s.is_active = TRUE AND lower(s.label) = lower(btrim(r.label)));

UPDATE activity_type r
   SET is_active = FALSE,
       superseded_by = (SELECT s.id FROM activity_type s
                         WHERE s.region_id IS NULL AND s.is_active = TRUE AND lower(s.label) = lower(btrim(r.label))
                         ORDER BY s.created_at, s.id LIMIT 1)
 WHERE r.region_id IS NOT NULL AND r.is_active = TRUE
   AND lower(btrim(r.label)) IN ('design', 'review', 'rework', 'coordination')
   AND EXISTS (SELECT 1 FROM activity_type s
                WHERE s.region_id IS NULL AND s.is_active = TRUE AND lower(s.label) = lower(btrim(r.label)));
