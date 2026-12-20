ALTER TABLE openai_workspace_user
  ADD COLUMN identity_conflict boolean NOT NULL DEFAULT false;

ALTER TABLE openai_workspace_daily_usage
  ADD COLUMN identity_held boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN openai_workspace_user.identity_conflict IS
  'Sticky review state after a workspace roster identity uniquely matches a different verified teammate. The existing historical identity link is preserved.';
COMMENT ON COLUMN openai_workspace_daily_usage.identity_held IS
  'The provider fact arrived while its roster identity was in conflict. It remains visible for workspace coverage and is excluded from teammate attribution.';
