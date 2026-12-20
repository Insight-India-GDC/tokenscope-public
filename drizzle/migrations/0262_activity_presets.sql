-- 0262: activity presets, a short list of work tags a budget can pick in place of the organisation's list (issue 1217).
--
-- A preset is a named list of tags. Each item rolls up to one activity_type (the enterprise list), so Business Unit,
-- region and enterprise reports, which add budgets on different presets together, speak one vocabulary. An item whose
-- name is already a standard tag rolls up to itself. A budget with no preset (activity_preset_id NULL) uses the
-- organisation's and region's list exactly as before. Additive: nothing existing is rewritten.

CREATE TABLE IF NOT EXISTS activity_preset (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT,
  is_standard BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS activity_preset_item (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  preset_id UUID NOT NULL REFERENCES activity_preset(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  description TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  rolls_up_to UUID NOT NULL REFERENCES activity_type(id)
);
CREATE UNIQUE INDEX IF NOT EXISTS activity_preset_item_label_uniq ON activity_preset_item (preset_id, lower(label));

ALTER TABLE project ADD COLUMN IF NOT EXISTS activity_preset_id UUID REFERENCES activity_preset(id);

INSERT INTO activity_preset (key, name, description, is_standard)
VALUES ('software-delivery', 'Software delivery',
        'Nine broad tags for building and running software, shared by people and agents so budgets compare across teams.', TRUE)
ON CONFLICT (key) DO NOTHING;

INSERT INTO activity_preset_item (preset_id, label, description, sort_order, rolls_up_to)
SELECT p.id, v.label, v.description, v.sort_order, a.id
  FROM activity_preset p
  JOIN (VALUES
    ('Design', 'Ideation, research, specs and planning the change.', 10, 'design'),
    ('Development', 'Building the change: a new feature, a refactor, a dependency update.', 20, 'development'),
    ('Bug Fix', 'Finding and fixing a defect. Counts as Development in Business Unit, region and enterprise reports.', 30, 'development'),
    ('Review', 'Reviewing a change, up to and including its first review.', 40, 'review'),
    ('Testing', 'Running tests, acceptance and staging checks, reproducing a bug.', 50, 'testing'),
    ('Release', 'Merge, deploy, release notes, publishing.', 60, 'release'),
    ('Operations', 'Infrastructure, incidents, alerts. Counts as Support and operations in wider reports.', 70, 'support and operations'),
    ('Coordination', 'Triage, planning, status and decisions.', 80, 'coordination'),
    ('Rework', 'Everything on a pull request after its first review, until it is merged. Set by an orchestrator or detection.', 90, 'rework')
  ) AS v(label, description, sort_order, standard) ON TRUE
  JOIN LATERAL (
    SELECT id FROM activity_type
     WHERE region_id IS NULL AND lower(label) = v.standard
     ORDER BY is_active DESC, created_at, id LIMIT 1
  ) a ON TRUE
 WHERE p.key = 'software-delivery'
ON CONFLICT DO NOTHING;
