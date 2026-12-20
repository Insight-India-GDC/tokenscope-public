export const daySeconds = 86_400
export const workspaces = {
  '9a1e0000-0000-4000-8000-000000000001': 'credits',
  '9a1e0000-0000-4000-8000-000000000002': 'usd',
}

const people = [
  { id: '01', email: 'enrolled@example.test', name: 'Enrolled' },
  { id: '02', email: 'unenrolled@example.test', name: 'Unenrolled' },
  { id: '03', email: null, name: null },
]

export function members(plan) {
  return people.map((person) => ({
    object: 'workspace.user',
    ...person,
    id: `user-synthetic-${plan}-${person.id}`,
    role: 'member',
    seat_type: 'codex',
    is_scim_managed: false,
  }))
}

const billingFields = ['credits', 'cost_usd', 'estimated_cost_usd']
const tokenFields = [
  'uncached_text_input_tokens',
  'cached_text_input_tokens',
  'text_output_tokens',
  'text_total_tokens',
]

function measure(plan, amount, { chats, messages, tokens }) {
  const values = { chats, messages, credits: null }
  if (amount === null) {
    values.cost_usd = null
  } else if (amount !== undefined) {
    if (plan === 'credits') {
      values.credits = amount
      values.cost_usd = null
      values.estimated_cost_usd = amount / 16
    } else {
      values.cost_usd = amount / 16
    }
  }
  if (tokens) {
    const [uncached, cached, output] = tokens
    values.uncached_text_input_tokens = uncached
    values.cached_text_input_tokens = cached
    values.text_output_tokens = output
    values.text_total_tokens = uncached + cached + output
  }
  return values
}

function sum(rows, fields) {
  const result = {}
  for (const field of fields) {
    const values = rows.map((row) => row[field]).filter((value) => value !== undefined)
    if (values.length === 0) continue
    const measured = values.filter((value) => value !== null)
    result[field] =
      measured.length === 0 ? null : measured.reduce((total, value) => total + value, 0)
  }
  return result
}

function dailyRow(start, member, metrics) {
  const totals = sum(metrics, ['chats', 'messages', ...billingFields, ...tokenFields])
  return {
    object: 'workspace.usage.result',
    start_time: start,
    end_time: start + daySeconds,
    user_id: member?.id ?? null,
    actor: member ? { type: 'ACCOUNT_USER', user_id: member.id, email: member.email } : null,
    totals,
    clients: metrics,
  }
}

export function usageRows(plan, firstDay, group, corrected) {
  const [enrolled, unenrolled, unresolved] = members(plan)
  const codex = (amount, messages, tokens) => ({
    client_id: 'CODEX_CLI',
    ...measure(plan, amount, { chats: Number(messages > 0), messages, tokens }),
  })
  const mixedClients = [
    codex(corrected ? 6 : 4, 4, plan === 'usd' ? [1200, 300, 450] : undefined),
    {
      client_id: 'CHAT_WEB',
      ...measure(plan, 2, { chats: 1, messages: 2, tokens: [100, 30, 50] }),
    },
  ]
  const mixedDay = dailyRow(firstDay, enrolled, mixedClients)
  mixedDay.models = [
    {
      model: 'gpt-5.6',
      speed: 'standard',
      ...sum(mixedClients, [...billingFields, ...tokenFields]),
    },
  ]
  mixedDay.code_attribution = { lines_of_code: { added: 25 } }

  const firstDayRows = [
    mixedDay,
    dailyRow(firstDay, unenrolled, [codex(2, 2, plan === 'usd' ? [900, 0, 200] : undefined)]),
    dailyRow(firstDay, unresolved, [codex(plan === 'credits' ? null : undefined, 1)]),
  ]
  const zeroDay = dailyRow(firstDay + daySeconds, enrolled, [codex(0, 0)])

  if (group !== 'workspace') return [...firstDayRows, zeroDay]

  const departedUsage = codex(1, 1)
  const allClients = [...firstDayRows.flatMap((row) => row.clients), departedUsage]
  const aggregateClients = [...new Set(allClients.map((client) => client.client_id))].map(
    (client_id) => ({
      client_id,
      ...sum(
        allClients.filter((client) => client.client_id === client_id),
        ['chats', 'messages', ...billingFields, ...tokenFields],
      ),
    }),
  )
  return [
    dailyRow(firstDay, null, aggregateClients),
    dailyRow(firstDay + daySeconds, null, zeroDay.clients),
  ]
}
