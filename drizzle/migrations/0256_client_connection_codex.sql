-- 0256: client_connection_setting learns the Codex client.
--
-- The server already provisions Codex emitters (EMIT_TOOLS); the connect policy
-- now lets an admin offer it. Widens the enabled_clients CHECK, adds the Codex
-- plugin name (same format CHECK as the others) and enables Codex on any saved
-- policy, so a deployment that saved a policy before this does not hide the
-- new guide. An absent row stays DEFAULT_CLIENT_CONNECTION (shared/connect.ts).

ALTER TABLE client_connection_setting
  DROP CONSTRAINT client_connection_setting_enabled_clients_check;

ALTER TABLE client_connection_setting
  ADD COLUMN codex_plugin TEXT NOT NULL DEFAULT 'tokenscope'
    CONSTRAINT client_connection_setting_codex_plugin_check CHECK (codex_plugin ~ '^[a-z0-9-]{1,64}$');

UPDATE client_connection_setting
   SET enabled_clients = array_append(enabled_clients, 'codex')
 WHERE NOT ('codex' = ANY(enabled_clients));

ALTER TABLE client_connection_setting
  ADD CONSTRAINT client_connection_setting_enabled_clients_check CHECK (
    cardinality(enabled_clients) >= 1
    AND enabled_clients <@ ARRAY['claude-code', 'copilot-cli', 'codex']::TEXT[]
  );
