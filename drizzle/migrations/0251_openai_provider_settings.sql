ALTER TABLE provider_enterprise
  ADD COLUMN openai_billing_plan text,
  ADD CONSTRAINT provider_enterprise_openai_settings_chk CHECK (
    (provider = 'openai' AND openai_billing_plan IS NOT NULL
      AND openai_billing_plan IN ('unconfirmed', 'enterprise-usd', 'enterprise-credits')
      AND external_id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      AND billing = 'tracked'
      AND github_app_id IS NULL
      AND flat_seat_price_usd IS NULL
      AND included_allowance_usd IS NULL
      AND overage_allocation_policy = 'consumption-share')
    OR
    (provider <> 'openai' AND openai_billing_plan IS NULL)
  );

COMMENT ON COLUMN provider_enterprise.openai_billing_plan IS
  'Configured source contract for an OpenAI workspace, independent of data access and chargeback.';
