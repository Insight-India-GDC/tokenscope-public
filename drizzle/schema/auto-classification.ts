import { sql } from 'drizzle-orm'
import {
  pgTable,
  uuid,
  text,
  integer,
  timestamp,
  date,
  index,
  primaryKey,
} from 'drizzle-orm/pg-core'
import { teammate } from './identity'
import { project } from './projects'

export const copilotDefaultProject = pgTable('copilot_default_project', {
  teammateId: uuid('teammate_id')
    .primaryKey()
    .references(() => teammate.id),
  projectId: uuid('project_id')
    .notNull()
    .references(() => project.id),
  setAt: timestamp('set_at', { withTimezone: true }).notNull().defaultNow(),
})

export const classificationRule = pgTable(
  'classification_rule',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    field: text('field').notNull(),
    matchType: text('match_type').notNull(),
    pattern: text('pattern').notNull(),
    activity: text('activity').notNull(),
    useCase: text('use_case'),
    sortOrder: integer('sort_order').notNull(),
    createdBy: uuid('created_by').references(() => teammate.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('classification_rule_order_idx').on(t.sortOrder, t.createdAt)],
)

export const classificationLateDrop = pgTable(
  'classification_late_drop',
  {
    day: date('day').notNull(),
    tool: text('tool').notNull(),
    count: integer('count').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.day, t.tool] })],
)
