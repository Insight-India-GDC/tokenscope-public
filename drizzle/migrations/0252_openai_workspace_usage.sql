CREATE TABLE openai_workspace_user (
  connection_id uuid NOT NULL REFERENCES provider_enterprise(id) ON DELETE CASCADE,
  provider_user_id text NOT NULL CHECK (provider_user_id <> ''),
  teammate_id uuid REFERENCES teammate(id) ON DELETE SET NULL,
  active_member boolean NOT NULL,
  last_seen_at timestamptz NOT NULL,
  PRIMARY KEY (connection_id, provider_user_id)
);

CREATE TABLE openai_workspace_usage_day (
  connection_id uuid NOT NULL REFERENCES provider_enterprise(id) ON DELETE CASCADE,
  usage_day date NOT NULL,
  billing_plan text NOT NULL CHECK (billing_plan IN ('enterprise-usd', 'enterprise-credits')),
  pulled_at timestamptz NOT NULL,
  PRIMARY KEY (connection_id, usage_day)
);

CREATE TABLE openai_workspace_daily_usage (
  connection_id uuid NOT NULL,
  usage_day date NOT NULL,
  provider_user_id text NOT NULL,
  client_id text NOT NULL CHECK (client_id <> ''),
  credits numeric,
  cost_usd numeric,
  estimated_cost_usd numeric,
  uncached_input_tokens bigint,
  cached_input_tokens bigint,
  output_tokens bigint,
  total_tokens bigint,
  messages bigint,
  chats bigint,
  PRIMARY KEY (connection_id, usage_day, provider_user_id, client_id),
  FOREIGN KEY (connection_id, usage_day)
    REFERENCES openai_workspace_usage_day(connection_id, usage_day) ON DELETE CASCADE
);

COMMENT ON COLUMN openai_workspace_daily_usage.provider_user_id IS
  'Empty for explicitly workspace-grouped rows, a stable provider ID for user-grouped rows.';
COMMENT ON TABLE openai_workspace_usage_day IS
  'Complete retrieved slices. A slice with no daily usage rows has no client breakdown evidence.';

CREATE POLICY openai_workspace_user_admin ON openai_workspace_user FOR ALL
  USING (current_setting('app.user_role', true) = 'global-finops');
CREATE POLICY openai_workspace_usage_day_admin ON openai_workspace_usage_day FOR ALL
  USING (current_setting('app.user_role', true) = 'global-finops');
CREATE POLICY openai_workspace_daily_usage_admin ON openai_workspace_daily_usage FOR ALL
  USING (current_setting('app.user_role', true) = 'global-finops');
