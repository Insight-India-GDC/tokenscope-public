import { sql } from 'drizzle-orm'
import {
  pgTable,
  uuid,
  text,
  date,
  numeric,
  smallint,
  timestamp,
  index,
  jsonb,
} from 'drizzle-orm/pg-core'
import { teammate, region, orgUnit } from './identity'
import { project } from './projects'

export const finopsCampaign = pgTable('finops_campaign', {
  id: uuid('id')
    .primaryKey()
    .default(sql`gen_random_uuid()`),
  name: text('name').notNull(),
  ask: text('ask').notNull(),
  ownerTeammateId: uuid('owner_teammate_id')
    .notNull()
    .references(() => teammate.id),
  lever: text('lever').notNull(),
  measure: text('measure').notNull(),
  targetValue: numeric('target_value', { precision: 14, scale: 6 }).notNull(),
  targetDay: smallint('target_day').notNull(),
  startDay: date('start_day').notNull(),
  decisionDay: date('decision_day').notNull(),
  audienceKind: text('audience_kind').notNull(),
  audienceRegionId: uuid('audience_region_id').references(() => region.id),
  audienceUnitId: uuid('audience_unit_id').references(() => orgUnit.id),
  audienceProjectId: uuid('audience_project_id').references(() => project.id),
  audienceGroupOid: text('audience_group_oid'),
  archivedAt: timestamp('archived_at', { withTimezone: true }),
  archivedBy: uuid('archived_by').references(() => teammate.id),
  createdBy: uuid('created_by')
    .notNull()
    .references(() => teammate.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

export const finopsCampaignResult = pgTable('finops_campaign_result', {
  campaignId: uuid('campaign_id')
    .primaryKey()
    .references(() => finopsCampaign.id, { onDelete: 'cascade' }),
  computedThrough: date('computed_through').notNull(),
  computedAt: timestamp('computed_at', { withTimezone: true }).notNull().defaultNow(),
  body: jsonb('body').notNull(),
})

export const finopsAnnotation = pgTable(
  'finops_annotation',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    day: date('day').notNull(),
    title: text('title').notNull(),
    note: text('note'),
    campaignId: uuid('campaign_id').references(() => finopsCampaign.id, { onDelete: 'cascade' }),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => teammate.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('finops_annotation_day_idx').on(t.day)],
)
