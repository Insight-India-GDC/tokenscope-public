import { sql } from 'drizzle-orm'
import { pgTable, uuid, text, boolean, integer, timestamp, uniqueIndex, type AnyPgColumn } from 'drizzle-orm/pg-core'
import { region, teammate } from './identity'

export const activityType = pgTable('activity_type', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  regionId: uuid('region_id').references(() => region.id),
  label: text('label').notNull(),
  isStandard: boolean('is_standard').notNull().default(true),
  sortOrder: integer('sort_order').notNull().default(0),
  isActive: boolean('is_active').notNull().default(true),
  part: text('part'),
  supersededBy: uuid('superseded_by').references((): AnyPgColumn => activityType.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export const taggingGuidance = pgTable('tagging_guidance', {
  regionId: uuid('region_id').primaryKey().references(() => region.id),
  body: text('body').notNull(),
  updatedBy: uuid('updated_by').references(() => teammate.id),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

export const activityPreset = pgTable('activity_preset', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  key: text('key').notNull().unique(),
  name: text('name').notNull(),
  description: text('description'),
  isStandard: boolean('is_standard').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export const activityPresetItem = pgTable(
  'activity_preset_item',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    presetId: uuid('preset_id')
      .notNull()
      .references(() => activityPreset.id, { onDelete: 'cascade' }),
    label: text('label').notNull(),
    description: text('description'),
    sortOrder: integer('sort_order').notNull().default(0),
    rollsUpTo: uuid('rolls_up_to')
      .notNull()
      .references(() => activityType.id),
  },
  (t) => [uniqueIndex('activity_preset_item_label_uniq').on(t.presetId, sql`lower(${t.label})`)],
)
