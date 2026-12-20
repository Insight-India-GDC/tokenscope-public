import { z } from 'zod'

const id = z.string().min(1).max(512)
const money = z.number().nonnegative().nullable()
const measures = z.object({
  credits: money,
  cost_usd: money.optional(),
  estimated_cost_usd: money.optional(),
  uncached_text_input_tokens: z.int().nonnegative().optional(),
  cached_text_input_tokens: z.int().nonnegative().optional(),
  text_output_tokens: z.int().nonnegative().optional(),
  text_total_tokens: z.int().nonnegative().optional(),
})
const usageMeasures = measures.extend({
  chats: z.int().nonnegative(),
  messages: z.int().nonnegative(),
})
const usageRow = z.object({
  object: z.literal('workspace.usage.result'),
  start_time: z.int(),
  end_time: z.int(),
  user_id: id.nullable(),
  actor: z
    .object({ type: z.string(), user_id: id, email: z.string().max(320).nullish() })
    .nullable(),
  totals: usageMeasures,
  clients: z.array(usageMeasures.extend({ client_id: id })),
  models: z.array(measures.extend({ model: id, speed: id })).nullish(),
})

const member = z.object({
  object: z.literal('workspace.user'),
  id,
  email: z.string().max(320).nullable(),
})

export const usagePage = z.object({
  object: z.literal('page'),
  data: z.array(usageRow),
  has_more: z.boolean(),
  next_page: z.string().max(4_096).nullable(),
})

export const memberPage = z.object({
  object: z.literal('list'),
  data: z.array(member),
  has_more: z.boolean(),
  last_id: id.nullable(),
})

export type OpenAiDailyUsageRow = z.infer<typeof usageRow>
export type OpenAiWorkspaceMember = z.infer<typeof member>
