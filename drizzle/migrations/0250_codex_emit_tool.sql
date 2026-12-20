-- Keep device writes aligned with the emit tools accepted by /setup/redeem.
CREATE OR REPLACE FUNCTION instance_attestation_tool_nonblank()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF btrim(NEW.tool) = '' THEN
    RAISE EXCEPTION
      'instance_attestation.tool must be non-blank (instance_id=%)', NEW.instance_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.tool NOT IN ('claude-code', 'copilot-cli', 'codex') THEN
    RAISE EXCEPTION
      'instance_attestation.tool must be one of claude-code, copilot-cli, codex (got %, instance_id=%)',
      NEW.tool, NEW.instance_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION instance_attestation_tool_nonblank() IS
  'Requires a non-blank tool from the closed set served by requireEmitTool() and buildOtelBundle() in server/auth/emit-provision.ts.';
