import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { test } from 'node:test'
import { createOpenAiShim } from './server.js'

const credits = '9a1e0000-0000-4000-8000-000000000001'
const usd = '9a1e0000-0000-4000-8000-000000000002'
const start = Date.parse('2026-12-10T00:00:00Z') / 1_000
const end = Date.parse('2026-12-11T00:00:00Z') / 1_000
const empty = Date.parse('2026-12-12T00:00:00Z') / 1_000

async function localApi(t, options = {}) {
  const keys = { admin: randomUUID(), members: randomUUID(), usage: randomUUID() }
  const server = createOpenAiShim({
    OPENAI_SHIM_ADMIN_KEY: keys.admin,
    OPENAI_SHIM_MEMBER_KEY: keys.members,
    OPENAI_SHIM_USAGE_KEY: keys.usage,
    OPENAI_SHIM_FIRST_DAY: '2026-12-10',
    ...options,
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(
    () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      }),
  )
  const base = `http://127.0.0.1:${server.address().port}`
  const request = (path, params, key = keys.admin) => {
    const url = new URL(path, base)
    url.search = new URLSearchParams(params)
    return fetch(url, { headers: key ? { authorization: `Bearer ${key}` } : {} })
  }
  return {
    keys,
    usage: (workspace, params = {}, key) =>
      request(
        `/v1/analytics/workspaces/${workspace}/usage`,
        { start_time: start, end_time: end, ...params },
        key,
      ),
    members: (workspace, params, key) =>
      request(`/v1/manage/workspaces/${workspace}/users`, params, key),
  }
}

async function ok(response) {
  assert.equal(response.status, 200)
  return response.json()
}

test('retrieves both Enterprise billing modes with the documented envelopes and measures', async (t) => {
  const api = await localApi(t)
  const creditPage = await ok(await api.usage(credits, { limit: 1 }))
  const dollarPage = await ok(await api.usage(usd, { limit: 1 }))
  assert.equal(creditPage.object, 'page')
  assert.equal(creditPage.has_more, true)
  assert.equal(typeof creditPage.next_page, 'string')

  const [creditRow] = creditPage.data
  const [dollarRow] = dollarPage.data
  assert.equal(creditRow.object, 'workspace.usage.result')
  assert.equal(creditRow.start_time, start)
  assert.equal(creditRow.end_time, end)
  assert.deepEqual(creditRow.actor, {
    type: 'ACCOUNT_USER',
    user_id: creditRow.user_id,
    email: 'enrolled@example.test',
  })
  assert.equal(creditRow.totals.credits, 6)
  assert.equal(creditRow.totals.cost_usd, null)
  assert.equal(creditRow.totals.estimated_cost_usd, 0.375)
  assert.equal(dollarRow.totals.credits, null)
  assert.equal(dollarRow.totals.cost_usd, 0.375)
  assert.equal('estimated_cost_usd' in dollarRow.totals, false)
  assert.deepEqual(
    dollarRow.clients.map((client) => client.client_id),
    ['CODEX_CLI', 'CHAT_WEB'],
  )
  assert.equal(dollarRow.clients[0].uncached_text_input_tokens, 1_200)
  assert.equal('text_total_tokens' in creditRow.clients[0], false)
  assert.equal(dollarRow.models[0].text_total_tokens, 2_130)
  assert.equal(dollarRow.code_attribution.lines_of_code.added, 25)

  const rows = [...creditPage.data]
  let next = creditPage.next_page
  while (next !== null) {
    const page = await ok(await api.usage(credits, { limit: 1, page: next }))
    rows.push(...page.data)
    assert.equal(page.has_more, page.next_page !== null)
    next = page.next_page
  }
  assert.equal(rows.length, 3)
  assert.equal(new Set(rows.map((row) => row.user_id)).size, 3)
  assert.equal(rows[1].actor.email, 'unenrolled@example.test')
  assert.equal(rows[2].actor.email, null)
  assert.equal(rows[2].totals.credits, null)
  assert.equal(rows[2].totals.cost_usd, null)
  const unresolvedUsd = (await ok(await api.usage(usd))).data[2]
  assert.equal('cost_usd' in unresolvedUsd.totals, false)
  assert.equal('models' in unresolvedUsd, false)

  const workspace = (await ok(await api.usage(credits, { group: 'workspace' }))).data[0]
  assert.equal(workspace.actor, null)
  assert.equal(workspace.user_id, null)
  assert.equal(workspace.totals.credits, 9)
  assert.equal(
    rows.reduce((sum, row) => sum + (row.totals.credits ?? 0), 0),
    8,
  )
  assert.equal((await api.usage(credits, { limit: 2, page: creditPage.next_page })).status, 400)
  assert.equal((await api.usage(usd, { limit: 1, page: creditPage.next_page })).status, 400)
})

test('joins active members by stable IDs and pages after the last member', async (t) => {
  const api = await localApi(t)
  const first = await ok(await api.members(usd, { limit: 1 }))
  const second = await ok(await api.members(usd, { limit: 2, after: first.last_id }))
  assert.equal(first.object, 'list')
  assert.equal(first.first_id, first.last_id)
  assert.equal(first.has_more, true)
  assert.equal(second.has_more, false)
  assert.equal(second.last_id, second.data[1].id)

  const roster = [...first.data, ...second.data]
  assert.deepEqual(
    roster.map((member) => member.id),
    (await ok(await api.usage(usd))).data.map((row) => row.user_id),
  )
  assert.deepEqual(roster[0], {
    object: 'workspace.user',
    id: first.first_id,
    email: 'enrolled@example.test',
    name: 'Enrolled',
    role: 'member',
    seat_type: 'codex',
    is_scim_managed: false,
  })
  assert.equal(roster[2].email, null)
  assert.deepEqual(
    (await ok(await api.members(usd, { email: ' ENROLLED@EXAMPLE.TEST ' }))).data,
    first.data,
  )
  assert.deepEqual(await ok(await api.members(usd, { email: 'absent@example.test' })), {
    object: 'list',
    data: [],
    first_id: null,
    last_id: null,
    has_more: false,
  })
  assert.equal((await api.members(usd, { email: 'enrolled@example.test', after: '' })).status, 400)
  assert.equal((await api.members(usd, { after: 'user-absent' })).status, 404)
})

test('keeps UTC bounds, explicit zero and absent days distinct', async (t) => {
  const api = await localApi(t)
  assert.equal(
    (await ok(await api.usage(usd, { start_time: start + 60, end_time: end + 60 }))).data.length,
    3,
  )
  const zero = await ok(await api.usage(usd, { start_time: end, end_time: empty }))
  assert.equal(zero.data.length, 1)
  assert.equal(zero.data[0].totals.cost_usd, 0)
  assert.equal(zero.data[0].totals.messages, 0)

  for (const window of [
    { start_time: end, end_time: end },
    { start_time: empty, end_time: empty + 86_400 },
  ]) {
    assert.deepEqual(await ok(await api.usage(usd, window)), {
      object: 'page',
      data: [],
      has_more: false,
      next_page: null,
    })
  }
  assert.equal((await api.usage(usd, { end_time: start - 1 })).status, 400)
  assert.equal((await api.usage(usd, { start_time: '2026-12-10' })).status, 400)
  assert.equal((await api.usage(usd, { limit: 30_001 })).status, 400)
  assert.equal((await api.usage(usd, { group: 'user' })).status, 400)
  assert.equal((await api.usage(usd, { include: 'tools' })).status, 400)
  assert.equal((await api.members(usd, { limit: 1_001 })).status, 400)
})

test('distinguishes missing auth, denied scope, throttling and partial pulls', async (t) => {
  const api = await localApi(t, { OPENAI_SHIM_USAGE_FAILURE: 'rate-limit-once' })
  assert.equal((await api.usage(usd, {}, null)).status, 401)
  assert.equal((await api.usage(usd, {}, randomUUID())).status, 401)
  assert.equal((await api.usage(usd, {}, api.keys.members)).status, 403)
  assert.equal((await api.members(usd, {}, api.keys.usage)).status, 403)
  assert.equal((await api.usage(randomUUID())).status, 403)

  const throttled = await api.usage(usd, {}, api.keys.usage)
  assert.equal(throttled.status, 429)
  assert.equal(throttled.headers.get('retry-after'), '1')
  assert.equal((await api.usage(usd, {}, api.keys.usage)).status, 200)
  assert.equal((await api.members(usd, {}, api.keys.members)).status, 200)

  const partial = await localApi(t, { OPENAI_SHIM_USAGE_FAILURE: 'continuation' })
  const first = await ok(await partial.usage(usd, { limit: 1 }))
  assert.equal(first.has_more, true)
  assert.equal((await partial.usage(usd, { limit: 1, page: first.next_page })).status, 500)
})

test('publishes a late correction under the same workspace, user and UTC day', async (t) => {
  const original = await localApi(t)
  const corrected = await localApi(t, { OPENAI_SHIM_REVISION: 'corrected' })
  for (const [workspace, field] of [
    [credits, 'credits'],
    [usd, 'cost_usd'],
  ]) {
    const old = (await ok(await original.usage(workspace))).data[0]
    const changed = (await ok(await corrected.usage(workspace))).data[0]
    assert.equal(changed.user_id, old.user_id)
    assert.equal(changed.start_time, old.start_time)
    assert.equal(changed.end_time, old.end_time)
    assert.ok(changed.totals[field] > old.totals[field])
    assert.deepEqual((await ok(await corrected.usage(workspace))).data[0], changed)
  }
})
