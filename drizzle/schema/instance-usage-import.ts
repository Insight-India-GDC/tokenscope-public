import { pgTable, uuid, integer, numeric, timestamp } from 'drizzle-orm/pg-core'
import { teammate } from './identity'
import { instanceAttestation } from './instance-attestation'

export const instanceUsageImport = pgTable('instance_usage_import', {
  instanceId: uuid('instance_id')
    .primaryKey()
    .references(() => instanceAttestation.instanceId),
  teammateId: uuid('teammate_id')
    .notNull()
    .references(() => teammate.id),
  importId: uuid('import_id').notNull(),
  windowFrom: timestamp('window_from', { withTimezone: true }).notNull(),
  windowTo: timestamp('window_to', { withTimezone: true }).notNull(),
  batches: integer('batches').notNull().default(0),
  recordsReceived: integer('records_received').notNull().default(0),
  rowsNew: integer('rows_new').notNull().default(0),
  usd: numeric('usd', { precision: 14, scale: 6 }).notNull().default('0'),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
})
