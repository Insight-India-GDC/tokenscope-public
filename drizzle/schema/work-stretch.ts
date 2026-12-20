import { sql } from 'drizzle-orm'
import { pgTable, uuid, text, boolean, integer, timestamp, index, primaryKey } from 'drizzle-orm/pg-core'
import { region, teammate } from './identity'
import { activityType } from './activity-type'

export const workStretch = pgTable(
  'work_stretch',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    teammateId: uuid('teammate_id')
      .notNull()
      .references(() => teammate.id),
    claudeSessionId: text('claude_session_id').notNull(),
    activity: text('activity'),
    useCase: text('use_case'),
    workItem: text('work_item'),
    source: text('source').notNull(),
    tsFrom: timestamp('ts_from', { withTimezone: true }).notNull(),
    repoFingerprint: text('repo_fingerprint'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('work_stretch_session_idx').on(t.claudeSessionId, t.teammateId, t.tsFrom),
    index('work_stretch_created_idx').on(t.createdAt),
  ],
)

export const workItemDelivery = pgTable(
  'work_item_delivery',
  {
    teammateId: uuid('teammate_id')
      .notNull()
      .references(() => teammate.id),
    workItem: text('work_item').notNull(),
    source: text('source').notNull(),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.teammateId, t.workItem] }), index('work_item_delivery_item_idx').on(t.workItem)],
)

export const workSourcePreference = pgTable('work_source_preference', {
  teammateId: uuid('teammate_id')
    .primaryKey()
    .references(() => teammate.id),
  assistantOff: boolean('assistant_off').notNull().default(false),
  detectionOff: boolean('detection_off').notNull().default(false),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

export const activityUseCase = pgTable('activity_use_case', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  activityTypeId: uuid('activity_type_id')
    .notNull()
    .references(() => activityType.id),
  regionId: uuid('region_id').references(() => region.id),
  label: text('label').notNull(),
  isStandard: boolean('is_standard').notNull().default(true),
  sortOrder: integer('sort_order').notNull().default(0),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})
