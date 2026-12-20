export const OPENAI_BILLING_PLANS = ['unconfirmed', 'enterprise-usd', 'enterprise-credits'] as const

export type OpenaiBillingPlan = (typeof OPENAI_BILLING_PLANS)[number]
