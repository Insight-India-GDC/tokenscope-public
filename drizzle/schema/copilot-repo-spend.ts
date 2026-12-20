import { sql } from 'drizzle-orm'
import { pgTable, uuid, date, integer, numeric, text, timestamp, primaryKey } from 'drizzle-orm/pg-core'
import { providerEnterprise } from './governance'

export const copilotRepoSpend = pgTable('copilot_repo_spend', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  month: date('month').notNull(),
  providerEnterpriseId: uuid('provider_enterprise_id')
    .notNull()
    .references(() => providerEnterprise.id),
  organizationName: text('organization_name').notNull().default(''),
  repositoryName: text('repository_name').notNull(),
  repoKey: text('repo_key').notNull(),
  repoFingerprint: text('repo_fingerprint'),
  sku: text('sku').notNull().default(''),
  netUsd: numeric('net_usd', { precision: 14, scale: 6 }).notNull().default('0'),
  grossUsd: numeric('gross_usd', { precision: 14, scale: 6 }).notNull().default('0'),
  itemCount: integer('item_count').notNull().default(0),
  pulledAt: timestamp('pulled_at', { withTimezone: true }).notNull().defaultNow(),
})

export const copilotRepoNamingMonth = pgTable(
  'copilot_repo_naming_month',
  {
    providerEnterpriseId: uuid('provider_enterprise_id')
      .notNull()
      .references(() => providerEnterprise.id),
    month: date('month').notNull(),
    itemsTotal: integer('items_total').notNull().default(0),
    itemsNamed: integer('items_named').notNull().default(0),
    pulledAt: timestamp('pulled_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.providerEnterpriseId, t.month] })],
)
