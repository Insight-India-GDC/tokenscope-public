// @vitest-environment node
import { mkdtemp, rm, readFile, mkdir, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  runCodexThreadSync,
  syncCodexThread,
} from '../../../codex-plugin/scripts/codex-thread-sync.mjs'
import {
  advanceThreadSnapshot,
  baselineThreadSnapshot,
} from '../../../codex-plugin/scripts/codex-thread-delta.mjs'
import {
  normalizeThreadSource,
  readCodexThread,
} from '../../../codex-plugin/scripts/codex-thread-source.mjs'
import { codexUsageEnvelope } from '../../../codex-plugin/scripts/codex-usage.mjs'
import * as threadStore from '../../../codex-plugin/scripts/codex-thread-store.mjs'
import { computeCodeHash } from '../../../plugin/scripts/tokenscope-project.mjs'

const { threadStateHome } = threadStore

const instance = '9a1e0000-0000-4000-8000-000000000001'
const thread = '9a1e0000-0000-4000-8000-000000000002'
const cutover = '9a1e0000-0000-4000-8000-000000000003'
const workspace = '9a1e0000-0000-4000-8000-000000000004'
const otherWorkspace = '9a1e0000-0000-4000-8000-000000000005'
const child = '9a1e0000-0000-4000-8000-000000000006'
const nextCutover = '9a1e0000-0000-4000-8000-000000000007'
const first = '2026-12-17T07:00:00.000Z'
const second = '2026-12-17T07:01:00.000Z'
const third = '2026-12-17T07:02:00.000Z'
const marker = 'PRIVATE_OMISSION_FIXTURE'
const account = {
  userId: 'user_fixture',
  account: { type: 'chatgpt', planType: 'enterprise', email: marker },
  workspaceRouting: { chatgptAccountId: workspace },
}

function group(model: string, input: number, output: number, cachedInputTokens: number) {
  return {
    model,
    inputTokens: input,
    netNewInputTokens: input - cachedInputTokens,
    outputTokens: output,
    cachedInputTokens,
    reasoningEffort: marker,
  }
}

function source({
  id = thread,
  parentThreadId = undefined as string | undefined,
  actualParent = parentThreadId,
  native = null as number | null,
  estimated = null as number | null,
  credits = 0 as number | null,
  groups = [] as ReturnType<typeof group>[],
  firstAt = first,
  accountBefore = account,
  accountAfter = accountBefore,
  forkedFromId = null as string | null,
  cwd = '',
  threadSource = 'exec',
} = {}) {
  return normalizeThreadSource({
    threadId: id,
    parentThreadId,
    account: accountBefore,
    finalAccount: accountAfter,
    thread: {
      id,
      parentThreadId: actualParent ?? null,
      attachedToThreadId: null,
      forkedFromId,
      cwd,
      createdAt: Date.parse(firstAt) / 1000,
      source: actualParent
        ? { subAgent: { thread_spawn: { parent_thread_id: actualParent } } }
        : threadSource,
      preview: marker,
      path: marker,
      turns: [marker],
    },
    usage: {
      threadId: id,
      groups,
      estimatedUsageCreditsMicros: credits,
      nativeUsageUsdMicros: native,
      estimatedUsageUsdMicros: estimated,
      summary: marker,
    },
  })
}

describe('Codex App Server metadata and counters', () => {
  it.each(['cloud', 'mcp', 'unknown'])('rejects an unqualified source label %s', (threadSource) => {
    expect(source({ threadSource })).toEqual({ reason: 'source-unverified' })
  })

  it('keeps only comparable model counters and verified account routing evidence', () => {
    const result = source({
      groups: [group('gpt-6', 30, 8, 20), group('gpt-6', 10, 3, 4)],
      native: 123,
    })
    expect(result.snapshot).toMatchObject({
      accountKey: expect.stringMatching(/^[a-f0-9]{64}$/),
      models: [['gpt-6', [16, 11, 24]]],
      nativeUsd: 123,
    })
    expect(JSON.stringify(result)).not.toContain(marker)
    expect(JSON.stringify(result)).not.toContain(workspace)
    expect(
      source({
        accountAfter: { ...account, workspaceRouting: { chatgptAccountId: otherWorkspace } },
      }),
    ).toEqual({
      reason: 'account-unverified',
    })
    expect(source({ id: child, actualParent: thread })).toEqual({ reason: 'lineage-unverified' })
    expect(source({ id: child, parentThreadId: thread, actualParent: otherWorkspace })).toEqual({
      reason: 'lineage-unverified',
    })
    const personal = source({
      accountBefore: {
        ...account,
        workspaceRouting: null,
        account: { ...account.account, planType: 'plus' },
      },
    })
    expect(personal.snapshot).toMatchObject({ accountKey: expect.stringMatching(/^[a-f0-9]{64}$/) })
    expect(personal.snapshot).not.toHaveProperty('accountClass')
    expect(personal.snapshot).not.toHaveProperty('workspaceHash')
    expect(result.snapshot).not.toHaveProperty('workspaceHash')
  })

  it('uses a zero baseline for a verified empty new fork and holds pre-existing lifetime balances', () => {
    const fork = source({ forkedFromId: child })
    expect(baselineThreadSnapshot(fork, first, 'fork').zeroOpening).toBe(true)
    expect(baselineThreadSnapshot(fork, first, 'resume').zeroOpening).toBe(false)
    const inherited = source({ forkedFromId: child, groups: [group('gpt-6', 10, 0, 0)] })
    expect(baselineThreadSnapshot(inherited, first, 'fork').zeroOpening).toBe(false)
  })

  it('uses a single mixed-model monetary carrier and stable safe OTLP fields', () => {
    const previous = baselineThreadSnapshot(source(), first, 'startup')
    const snapshot = source({
      groups: [group('gpt-6', 100, 10, 40), group('gpt-6-mini', 25, 1, 5)],
      native: 12_345,
      estimated: 12_111,
      credits: 45,
    }).snapshot
    const args = { threadId: thread, cutover, previous, snapshot, observedAt: second }
    const observed = advanceThreadSnapshot(args)
    expect(advanceThreadSnapshot(args)).toEqual(observed)
    expect(
      observed.records?.map((row) => [row.model, row.inputTokens, row.threadObservation.usdMicros]),
    ).toEqual([
      ['gpt-6', 60, 0],
      ['gpt-6-mini', 20, 0],
      ['codex-mixed-models', 0, 12_345],
    ])
    const carrier = observed.records?.at(-1)
    expect(carrier?.threadObservation).toMatchObject({ creditMicros: 45, costSource: 'native-usd' })
    const envelope = JSON.stringify(codexUsageEnvelope(carrier, instance))
    expect(envelope).toContain('tokenscope.codex.previous_observed_at')
    expect(envelope).toContain('codex-thread-usage')
    expect(envelope).not.toContain(marker)
    expect(envelope).not.toContain(account.userId)
    expect(new Set(observed.records?.map((row) => row.requestId)).size).toBe(3)
  })

  it('carries credit-only estimates on one measured model without a fake cost row', () => {
    const previous = baselineThreadSnapshot(source(), first, 'startup')
    const snapshot = source({
      groups: [group('gpt-6-mini', 25, 1, 5), group('gpt-6', 100, 10, 40)],
      credits: 45,
    }).snapshot
    const result = advanceThreadSnapshot({
      threadId: thread,
      cutover,
      previous,
      snapshot,
      observedAt: second,
    })
    expect(
      result.records?.map((row) => [
        row.model,
        row.inputTokens,
        row.threadObservation.creditMicros,
      ]),
    ).toEqual([
      ['gpt-6', 60, 45],
      ['gpt-6-mini', 20, undefined],
    ])
    expect(result.records?.every((row) => row.threadObservation.usdMicros === undefined)).toBe(true)
  })

  it('retains one native credit record when the observation has no new tokens or USD', () => {
    const groups = [group('gpt-6', 100, 10, 40), group('gpt-6-mini', 25, 1, 5)]
    const previous = baselineThreadSnapshot(source({ groups, credits: 10 }), first, 'resume')
    const result = advanceThreadSnapshot({
      threadId: thread,
      cutover,
      previous,
      observedAt: second,
      snapshot: source({ groups, credits: 50 }).snapshot,
    })
    expect(result.records).toMatchObject([
      {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        threadObservation: { creditMicros: 40 },
      },
    ])
    expect(result.records?.[0]?.threadObservation).not.toHaveProperty('usdMicros')
  })

  it('keeps measured zero and sends a later comparable USD-only increase once', () => {
    const previous = baselineThreadSnapshot(source(), first, 'startup')
    const groups = [group('gpt-6', 100, 10, 40)]
    const zero = advanceThreadSnapshot({
      threadId: thread,
      cutover,
      previous,
      observedAt: second,
      snapshot: source({ groups, native: 0 }).snapshot,
    })
    expect(zero.records?.[0]?.threadObservation).toMatchObject({
      usdMicros: 0,
      costSource: 'native-usd',
    })
    const delayed = advanceThreadSnapshot({
      threadId: thread,
      cutover,
      previous: zero.next,
      observedAt: third,
      snapshot: source({ groups, native: 123 }).snapshot,
    })
    expect(delayed.records).toMatchObject([
      {
        inputTokens: 0,
        outputTokens: 0,
        threadObservation: { usdMicros: 123, costSource: 'native-usd' },
      },
    ])
  })

  it('holds the token interval if a cumulative model disappears while a replacement appears', () => {
    const previous = baselineThreadSnapshot(
      source({ groups: [group('old-model', 80, 10, 30)], native: 100 }),
      first,
      'resume',
    )
    const snapshot = source({ groups: [group('replacement', 80, 10, 30)], native: 100 }).snapshot
    const result = advanceThreadSnapshot({
      threadId: thread,
      cutover,
      previous,
      snapshot,
      observedAt: second,
    })
    expect(result).toMatchObject({ gap: true, records: [] })
    expect(result.next?.models.map(([model]) => model)).toEqual(['old-model', 'replacement'])
  })

  it('keeps independently comparable tokens when another model resets', () => {
    const previous = baselineThreadSnapshot(
      source({
        groups: [group('a', 80, 10, 30), group('b', 80, 10, 30)],
        native: 100,
      }),
      first,
      'resume',
    )
    const snapshot = source({
      groups: [group('a', 20, 10, 10), group('b', 85, 11, 30)],
      native: 100,
    }).snapshot
    const result = advanceThreadSnapshot({
      threadId: thread,
      cutover,
      previous,
      snapshot,
      observedAt: second,
    })
    expect(result).toMatchObject({
      gap: true,
      records: [{ model: 'b', inputTokens: 5, outputTokens: 1 }],
    })
  })

  it('keeps a proven zero opening through an empty read before the first payable turn', () => {
    const previous = baselineThreadSnapshot(source(), first, 'startup')
    const unchanged = advanceThreadSnapshot({
      threadId: thread,
      cutover,
      previous,
      observedAt: second,
      snapshot: source().snapshot,
    })
    const observed = advanceThreadSnapshot({
      threadId: thread,
      cutover,
      previous: unchanged.next,
      observedAt: third,
      snapshot: source({ native: 57, groups: [group('gpt-6', 11, 2, 0)] }).snapshot,
    })
    expect(observed.records?.[0]?.threadObservation).toMatchObject({
      usdMicros: 57,
      costSource: 'native-usd',
    })
  })

  it('retains comparable tokens while holding an overlapping USD increase', () => {
    const previous = {
      ...baselineThreadSnapshot(
        source({ groups: [group('gpt-6', 20, 1, 0)], native: 200 }),
        first,
        'resume',
      ),
      pendingNative: true,
    }
    const snapshot = source({ groups: [group('gpt-6', 50, 2, 0)], native: 300 }).snapshot
    const result = advanceThreadSnapshot({
      threadId: thread,
      cutover,
      previous,
      snapshot,
      observedAt: second,
    })
    expect(result).toMatchObject({ gap: true, records: [{ inputTokens: 30, outputTokens: 1 }] })
    expect(result.records?.[0]?.threadObservation).not.toHaveProperty('usdMicros')
  })

  it('holds an amount that could overlap tokens already sent for rate-card pricing', () => {
    const previous = baselineThreadSnapshot(source(), first, 'resume')
    const g1 = [group('gpt-6', 40, 5, 10)]
    const unpriced = advanceThreadSnapshot({
      threadId: thread,
      cutover,
      previous,
      observedAt: second,
      snapshot: source({ groups: g1, native: null }).snapshot,
    })
    expect(unpriced.records?.[0]?.threadObservation).not.toHaveProperty('usdMicros')
    const learned = advanceThreadSnapshot({
      threadId: thread,
      cutover,
      previous: unpriced.next,
      observedAt: third,
      snapshot: source({ groups: g1, native: 400 }).snapshot,
    })
    expect(learned).toMatchObject({ gap: true, records: [] })
    const stillCatchingUp = advanceThreadSnapshot({
      threadId: thread,
      cutover,
      previous: learned.next,
      observedAt: '2026-12-17T07:02:30.000Z',
      snapshot: source({ groups: g1, native: 410 }).snapshot,
    })
    expect(stillCatchingUp).toMatchObject({ gap: true, records: [] })
    const settled = advanceThreadSnapshot({
      threadId: thread, cutover, previous: stillCatchingUp.next,
      observedAt: '2026-12-17T07:02:45.000Z', snapshot: source({ groups: g1, native: 410 }).snapshot,
    })
    const comparable = advanceThreadSnapshot({
      threadId: thread,
      cutover,
      previous: settled.next,
      observedAt: '2026-12-17T07:03:00.000Z',
      snapshot: source({ groups: [group('gpt-6', 50, 7, 15)], native: 437 }).snapshot,
    })
    expect(comparable.records?.[0]?.threadObservation).toMatchObject({ usdMicros: 27 })
  })

  it('keeps an estimate from being charged again when native USD catches up', () => {
    const initial = baselineThreadSnapshot(source({ estimated: 0 }), first, 'startup')
    const steps = [[null, 100, 10], [0, 100, 10], [100, 100, 10], [110, 100, 10], [110, 100, 10], [130, null, 20]] as const
    let previous = initial
    const amounts = steps.map(([native, estimated, tokens], index) => {
      const result = advanceThreadSnapshot({ threadId: thread, cutover, previous,
        snapshot: source({ native, estimated, groups: [group('gpt-6', tokens, 1, 0)] }).snapshot,
        observedAt: new Date(Date.parse(first) + (index + 1) * 60_000).toISOString(),
      })
      previous = result.next!
      return result.records?.map((record) => record.threadObservation.usdMicros)
    })
    expect(amounts).toEqual([[100], [], [], [], [], [20]])
  })

  it.each([false, true])('holds delayed estimates after a native price with resume=%s', (resume) => {
    let previous = baselineThreadSnapshot(source({ native: 0, estimated: 0 }), first, 'startup')
    const steps = [[200, 100, 10], [null, 200, 10], [null, 210, 10], [null, 210, 10],
      [null, 215, 10], [null, 220, 20], [null, 220, 20], [null, 240, 30]] as const
    const amounts = steps.map(([native, estimated, tokens], index) => {
      if (resume && index === 2) {
        previous = baselineThreadSnapshot(source({ estimated: 200, groups: [group('gpt-6', 10, 1, 0)] }),
          '2026-12-17T07:02:30.000Z', 'resume', previous)
      }
      const result = advanceThreadSnapshot({ threadId: thread, cutover, previous,
        snapshot: source({ native, estimated, groups: [group('gpt-6', tokens, 1, 0)] }).snapshot,
        observedAt: new Date(Date.parse(first) + (index + 1) * 60_000).toISOString(),
      })
      previous = result.next!
      return result.records?.map(({ threadObservation }) => threadObservation.usdMicros)
    })
    expect(amounts).toEqual([[200], [], [], [], [], [undefined], [], [20]])
  })

  it('keeps the established estimate when a new turn overlaps native catch-up', () => {
    let previous = baselineThreadSnapshot(source({ native: 0, estimated: 0 }), first, 'startup')
    const steps = [[null, 200, 10], [100, 200, 10], [250, 210, 20]] as const
    const amounts = steps.map(([native, estimated, tokens], index) => {
      const result = advanceThreadSnapshot({ threadId: thread, cutover, previous,
        snapshot: source({ native, estimated, groups: [group('gpt-6', tokens, 1, 0)] }).snapshot,
        observedAt: new Date(Date.parse(first) + (index + 1) * 60_000).toISOString(),
      })
      previous = result.next!
      return result.records?.map(({ threadObservation }) => threadObservation.usdMicros)
    })
    expect(amounts).toEqual([[200], [], [10]])
  })

  it.each([false, true])('holds advancing USD after rate-card pricing with resume=%s', (resume) => {
    let previous = baselineThreadSnapshot(source(), first, 'startup')
    const steps = [[null, 10], [100, 20], [200, 30], [200, 30], [300, 40], [400, 50]] as const
    const amounts = steps.map(([native, tokens], index) => {
      if (resume && index === 2) {
        previous = baselineThreadSnapshot(source({ native: 150, groups: [group('gpt-6', 20, 0, 0)] }),
          '2026-12-17T07:02:30.000Z', 'resume', previous)
      }
      const result = advanceThreadSnapshot({ threadId: thread, cutover, previous,
        snapshot: source({ native, groups: [group('gpt-6', tokens, 0, 0)] }).snapshot,
        observedAt: new Date(Date.parse(first) + (index + 1) * 60_000).toISOString(),
      })
      previous = result.next!
      if (index === 1) {
        const envelope = JSON.stringify(codexUsageEnvelope(result.records?.[0], instance))
        expect(envelope).toContain('overlap-held')
        expect(envelope).not.toContain('tokenscope.codex.usd_micros')
      }
      return result.records?.map(({ threadObservation }) => threadObservation)
    })
    expect(amounts[0]?.[0]).not.toHaveProperty('usdMicros')
    expect(amounts[1]?.[0]).toMatchObject({ pricingHeld: true })
    expect(amounts[2]?.[0]).toMatchObject({ pricingHeld: true })
    expect(amounts[3]).toEqual([])
    expect(amounts[4]?.[0]).toMatchObject({ usdMicros: 100, costSource: 'native-usd' })
    expect(amounts[5]?.[0]).toMatchObject({ usdMicros: 100, costSource: 'native-usd' })
  })

  it('keeps native pricing gap-free when both USD sources advance together', () => {
    let previous = baselineThreadSnapshot(source({ native: 0, estimated: 0 }), first, 'startup')
    for (const minute of [1, 2, 3]) {
      const result = advanceThreadSnapshot({ threadId: thread, cutover, previous,
        snapshot: source({ native: minute * 100, estimated: minute * 75,
          groups: [group('gpt-6', minute * 10, 0, 0)] }).snapshot,
        observedAt: new Date(Date.parse(first) + minute * 60_000).toISOString(),
      })
      expect(result.gap).toBe(false)
      expect(result.records?.[0]?.threadObservation).toMatchObject({ usdMicros: 100, costSource: 'native-usd' })
      previous = result.next!
    }
  })

  it('lets a flat reporting counter keep rate-card pricing for new tokens while catch-up stays held', () => {
    let previous = baselineThreadSnapshot(source(), first, 'startup')
    const amounts = [null, 100, 100, 150].map((native, index) => {
      const result = advanceThreadSnapshot({ threadId: thread, cutover, previous,
        snapshot: source({ native, groups: [group('gpt-6', (index + 1) * 10, 0, 0)] }).snapshot,
        observedAt: new Date(Date.parse(first) + (index + 1) * 60_000).toISOString(),
      })
      previous = result.next!
      return result.records?.[0]?.threadObservation
    })
    expect(amounts.map((observation) => observation?.pricingHeld)).toEqual([undefined, true, undefined, true])
    expect(amounts.every((observation) => observation?.usdMicros === undefined)).toBe(true)
  })

  it.each([
    { groups: [group('gpt-6', 50, 0, 0)], credits: 500 },
    { groups: [], credits: null },
  ])('preserves model and credit high-water marks across a partial resume %#', (resume) => {
    const original = source({ groups: [group('gpt-6', 100, 0, 0)], credits: 1_000 })
    const initial = baselineThreadSnapshot(original, first, 'resume')
    const previous = baselineThreadSnapshot(source(resume), second, 'resume', initial)
    const restored = advanceThreadSnapshot({ threadId: thread, cutover, previous,
      snapshot: original.snapshot, observedAt: third })
    expect(restored.records).toEqual([])
    const next = advanceThreadSnapshot({ threadId: thread, cutover, previous: restored.next,
      snapshot: source({ groups: [group('gpt-6', 110, 0, 0)], credits: 1_020 }).snapshot,
      observedAt: '2026-12-17T07:03:00.000Z' })
    expect(next.records).toMatchObject([{ inputTokens: 10, threadObservation: { creditMicros: 20 } }])
  })

  it.each(['native', 'estimated'] as const)('rebaselines %s USD after it disappears', (sourceKey) => {
    const baseline = baselineThreadSnapshot(source({ [sourceKey]: 100 }), first, 'resume')
    const absent = advanceThreadSnapshot({ threadId: thread, cutover, previous: baseline,
      snapshot: source().snapshot, observedAt: '2026-12-18T09:00:00.000Z' })
    const restored = advanceThreadSnapshot({ threadId: thread, cutover, previous: absent.next,
      snapshot: source({ [sourceKey]: 200 }).snapshot, observedAt: '2026-12-18T09:01:00.000Z' })
    expect(restored).toMatchObject({ records: [], gap: true })
    const next = advanceThreadSnapshot({ threadId: thread, cutover, previous: restored.next,
      snapshot: source({ [sourceKey]: 250 }).snapshot, observedAt: '2026-12-18T09:02:00.000Z' })
    expect(next.records).toMatchObject([{ threadObservation: { usdMicros: 50,
      previousObservedAt: '2026-12-18T09:01:00.000Z' } }])
  })
})

describe('durable Codex thread checkpoints', () => {
  let home: string
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'ts-codex-thread-'))
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(home, { recursive: true, force: true })
  })
  const sendAll = vi.fn(async (records, { onAcknowledged }) => {
    for (const row of records) await onAcknowledged(row)
    return records.length
  })

  it('attributes only post-resume usage from a local thread labelled vscode', async () => {
    const cwd = join(home, 'project')
    await mkdir(cwd)
    await writeFile(join(cwd, '.tokenscope'), 'project:\n  code: tokenscope-public\n')
    const send = vi.fn(sendAll)
    const options = { threadId: thread, store: { instance_id: instance }, cutover,
      codex: '/fixture/codex', home, send }
    const original = source({ threadSource: 'vscode', cwd, native: 1_000,
      groups: [group('gpt-6', 100, 2, 20)] })
    const current = source({ threadSource: 'vscode', cwd, native: 1_089,
      groups: [group('gpt-6', 110, 3, 24)] })

    await syncCodexThread({ ...options, mode: 'activate' })
    expect(await syncCodexThread({ ...options, mode: 'baseline', sourceHint: 'resume',
      now: () => new Date(first), read: async () => original })).toMatchObject({ added: 0, sent: 0 })
    expect(await syncCodexThread({ ...options, mode: 'observe',
      now: () => new Date(second), read: async () => current })).toMatchObject({ added: 1, sent: 1, pending: 0 })
    expect(send).toHaveBeenCalledOnce()
    expect(send.mock.calls[0]?.[0]).toMatchObject([{
      threadId: thread,
      projectCodeHash: computeCodeHash('tokenscope-public'),
      inputTokens: 6, outputTokens: 1, cacheReadTokens: 4,
      threadObservation: { usdMicros: 89, costSource: 'native-usd', previousObservedAt: first },
    }])
  })

  it('preserves fallback coverage when a same-account resume supplies a zero native baseline', async () => {
    const groups = [group('gpt-6', 10, 0, 0)]
    const options = {
      threadId: thread, store: { instance_id: instance }, cutover, codex: '/fixture/codex', home,
      send: sendAll,
    }
    await syncCodexThread({ ...options, mode: 'activate' })
    const measure = (sourceResult, minute, mode = 'observe', sourceHint = undefined) =>
      syncCodexThread({ ...options, mode, sourceHint, read: async () => sourceResult,
        now: () => new Date(Date.parse(first) + minute * 60_000) })
    await measure(source(), 0, 'baseline', 'startup')
    expect(await measure(source({ groups }), 1)).toMatchObject({ added: 1, sent: 1 })
    await measure({ reason: 'source-unavailable' }, 2, 'baseline', 'resume')
    await measure(source({ groups, native: 0 }), 3, 'baseline', 'resume')
    expect(await measure(source({ groups, native: 100 }), 4)).toMatchObject({
      added: 0, sent: 0, reason: 'measurement-gap',
    })
    await measure(source({ groups, native: 100 }), 5)
    expect(await measure(source({ groups: [group('gpt-6', 20, 0, 0)], native: 200 }), 6))
      .toMatchObject({ added: 1, sent: 1 })
    expect(sendAll.mock.lastCall?.[0][0].threadObservation).toMatchObject({ usdMicros: 100 })
  })

  it('reports incomplete status pages and rotates retries through later thread IDs', async () => {
    const directory = threadStateHome(home, instance, cutover)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const last = { requestId: 'later-pending-record' }
    const readPage = threadStore.pageThreadStates
    vi.spyOn(threadStore, 'pageThreadStates').mockImplementation((directory, options) =>
      readPage(directory, { ...options, limit: 2 }),
    )
    const create = async (index: number) => {
      const threadId = `9a1e0000-0000-4000-8000-${String(index).padStart(12, '0')}`
      await writeFile(
        join(directory, `${threadId}.json`),
        JSON.stringify({
          version: 1,
          threadId,
          pending: index === 2 ? [last] : [],
          gaps: 0,
        }),
        { mode: 0o600 },
      )
    }
    await Promise.all([0, 1, 2].map(create))
    const send = vi.fn(sendAll)
    const config = { store: { instance_id: instance }, cutover, home, send, deadline: Infinity }
    expect(await syncCodexThread({ ...config, mode: 'status' })).toMatchObject({
      registered: 3,
      scanned: 2,
      pending: 0,
      scanIncomplete: true,
    })
    expect(await syncCodexThread({ ...config, mode: 'status' })).toMatchObject({
      registered: 3,
      scanned: 1,
      pending: 1,
      scanIncomplete: true,
    })
    expect(await syncCodexThread({ ...config, mode: 'retry' })).toMatchObject({
      scanned: 2,
      sent: 0,
      scanIncomplete: true,
    })
    expect(await syncCodexThread({ ...config, mode: 'retry' })).toMatchObject({
      scanned: 1,
      sent: 1,
      pending: 0,
      scanIncomplete: true,
    })
    expect(send.mock.calls[0]?.[0]).toEqual([last])
  })

  it('reads only the account, metadata and cumulative usage from a local JSONL App Server', async () => {
    const answers = [
      {},
      account,
      { thread: { id: thread, source: 'exec', cwd: home, forkedFromId: null, preview: marker } },
      {
        threadUsage: {
          threadId: thread,
          groups: [group('gpt-6', 40, 2, 20)],
          nativeUsageUsdMicros: 385,
        },
      },
      account,
    ]
    const calls = join(home, 'requests.jsonl')
    const fixture = join(home, 'app-server.mjs')
    await writeFile(
      fixture,
      `
      import { createInterface } from 'node:readline'
      import { appendFileSync } from 'node:fs'
      const answers = ${JSON.stringify(answers)}
      for await (const line of createInterface({ input: process.stdin })) {
        const request = JSON.parse(line)
        appendFileSync(${JSON.stringify(calls)}, line + '\\n')
        if (request.id) process.stdout.write(JSON.stringify({ id: request.id, result: answers[request.id - 1] }) + '\\n')
      }
    `,
    )
    let serverClosed: Promise<void> | undefined
    const launch = vi.fn((_bin, args, options) => {
      expect(args).toContain('otel.exporter="none"')
      expect(args).toContain('otel.trace_exporter="none"')
      expect(args).toContain('otel.metrics_exporter="none"')
      const child = spawn(process.execPath, [fixture], options)
      serverClosed = new Promise((resolve) => child.once('close', () => resolve()))
      return child
    })
    const observed = await readCodexThread(process.execPath, thread, {
      home,
      spawnAppServer: launch,
    }).finally(async () => {
      await serverClosed
    })
    expect(observed.snapshot).toMatchObject({ models: [['gpt-6', [20, 2, 20]]], nativeUsd: 385 })
    expect(JSON.stringify(observed)).not.toContain(marker)
    const sent = (await readFile(calls, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(sent.map((request) => request.method)).toEqual([
      'initialize',
      'initialized',
      'account/read',
      'thread/read',
      'account/usage/read',
      'account/read',
    ])
    expect(sent[3].params).toEqual({ threadId: thread, includeTurns: false })
    expect(sent[4].params).toEqual({ threadId: thread })
  })

  it('serializes before send, persists partial acknowledgement and scopes recovery to the same cutover', async () => {
    const opening = source()
    const measured = source({
      groups: [group('a', 90, 10, 0), group('b', 70, 5, 0)],
      native: 32_100,
    })
    const read = vi.fn()
    const options = {
      threadId: thread,
      store: { instance_id: instance },
      cutover,
      codex: '/fixture/codex',
      home,
      read,
    }
    expect(await syncCodexThread({ ...options, mode: 'activate' })).toEqual({ active: true })
    expect(await syncCodexThread({ ...options, mode: 'observe' })).toEqual({
      reason: 'unregistered',
    })
    expect(read).not.toHaveBeenCalled()
    read.mockResolvedValueOnce(opening).mockResolvedValueOnce(measured)
    expect(
      await syncCodexThread({
        ...options,
        mode: 'baseline',
        sourceHint: 'startup',
        now: () => new Date(first),
      }),
    ).toEqual({ added: 0, pending: 0, sent: 0, gaps: 0 })
    const path = join(threadStateHome(home, instance, cutover), `${thread}.json`)
    const attempted = vi.fn(async (records, { onAcknowledged }) => {
      const state = JSON.parse(await readFile(path, 'utf8'))
      expect(state.pending).toEqual(records)
      await onAcknowledged(records[0])
      throw new Error('injected partial failure')
    })
    expect(
      await syncCodexThread({
        ...options,
        mode: 'observe',
        now: () => new Date(second),
        send: attempted,
      }),
    ).toMatchObject({ added: 3, pending: 2, sent: 1 })
    const awake = vi.fn(sendAll)
    expect(
      await syncCodexThread({ ...options, mode: 'retry', cutover: nextCutover, send: awake }),
    ).toMatchObject({ registered: 0, sent: 0 })
    expect(awake).not.toHaveBeenCalled()
    expect(await syncCodexThread({ ...options, mode: 'retry', send: awake })).toMatchObject({
      registered: 1,
      sent: 2,
      pending: 0,
    })
    expect(awake.mock.calls[0]?.[0]).toEqual(attempted.mock.calls[0]?.[0].slice(1))
    expect(JSON.stringify(awake.mock.calls[0]?.[0])).not.toContain(marker)
  })

  it('inherits the frozen project for a verified direct child and never emits the child session ID', async () => {
    const project = join(home, 'repo')
    await mkdir(project)
    await writeFile(join(project, '.tokenscope'), 'PROJECT-A\n')
    const rootOpening = source({ cwd: project })
    const childOpening = source({ id: child, parentThreadId: thread })
    const childDelta = source({
      id: child,
      parentThreadId: thread,
      groups: [group('gpt-6', 40, 1, 5)],
      native: 241,
    })
    const dir = { store: { instance_id: instance }, cutover, codex: '/fixture/codex', home }
    await syncCodexThread({ ...dir, mode: 'activate' })
    const read = vi
      .fn()
      .mockResolvedValueOnce(rootOpening)
      .mockResolvedValueOnce(childOpening)
      .mockResolvedValueOnce(childDelta)
    await syncCodexThread({
      ...dir,
      threadId: thread,
      mode: 'baseline',
      sourceHint: 'startup',
      read,
      now: () => new Date(first),
    })
    const path = join(threadStateHome(home, instance, cutover), `${thread}.json`)
    const rootState = JSON.parse(await readFile(path, 'utf8'))
    await writeFile(join(project, '.tokenscope'), 'PROJECT-B\n')
    const details = { ...dir, threadId: child, parentThreadId: thread, read, send: vi.fn(sendAll) }
    expect(
      await syncCodexThread({
        ...details,
        mode: 'baseline-child',
        sourceHint: 'subagent-start',
        now: () => new Date(first),
      }),
    ).toMatchObject({ gaps: 0, pending: 0 })
    expect(
      await syncCodexThread({ ...details, mode: 'observe-child', now: () => new Date(second) }),
    ).toMatchObject({ gaps: 0, added: 1, sent: 1 })
    expect(details.send.mock.calls[0]?.[0]).toMatchObject([
      {
        threadId: thread,
        projectCodeHash: rootState.projectCodeHash,
        threadObservation: { usdMicros: 241 },
      },
    ])
    expect(read.mock.calls[2]?.[2]).toMatchObject({ parentThreadId: thread })
  })

  it('prevents retired cutovers from producing records but lets them retry saved records', async () => {
    const input = { home, store: { instance_id: instance }, cutover, threadId: thread }
    const read = vi.fn()
    expect(await syncCodexThread({ ...input, mode: 'observe', read })).toEqual({
      reason: 'cutover-inactive',
    })
    expect(read).not.toHaveBeenCalled()
    await syncCodexThread({ ...input, mode: 'activate' })
    await syncCodexThread({
      ...input,
      mode: 'baseline',
      sourceHint: 'startup',
      now: () => new Date(first),
      read: async () => source(),
    })
    const observed = source({ groups: [group('gpt-6', 20, 3, 10)], native: 87 })
    const noConnection = vi.fn().mockRejectedValue(new Error('offline'))
    await syncCodexThread({
      ...input,
      mode: 'observe',
      now: () => new Date(second),
      read: async () => observed,
      send: noConnection,
    })

    const result = await syncCodexThread({
      ...input,
      mode: 'recover',
      read: async () => {
        await syncCodexThread({ ...input, mode: 'deactivate' })
        return source({ groups: [group('gpt-6', 40, 6, 20)], native: 148 })
      },
      now: () => new Date(third),
      send: noConnection,
    })
    expect(result).toEqual({ reason: 'cutover-inactive' })
    expect(await syncCodexThread({ ...input, mode: 'recover', read })).toEqual({
      reason: 'cutover-inactive',
    })
    expect(read).not.toHaveBeenCalled()
    expect(await syncCodexThread({ ...input, mode: 'activate' })).toEqual({
      reason: 'cutover-retired',
    })
    expect(await syncCodexThread({ ...input, mode: 'activate', cutover: nextCutover })).toEqual({
      active: true,
    })
    expect(await syncCodexThread({ ...input, mode: 'retry', send: sendAll })).toMatchObject({
      sent: 1,
      pending: 0,
    })
  })

  it('limits hook input to exact parent and child identifiers', async () => {
    const input = Readable.from([
      Buffer.from(JSON.stringify({ session_id: thread, agent_id: child, transcript_path: marker })),
    ])
    const handle = vi.fn().mockResolvedValue({ pending: 0, added: 0 })
    await runCodexThreadSync(
      ['--baseline-child', '--cutover', cutover, '--codex', '/fixture/codex'],
      input,
      handle,
    )
    expect(handle).toHaveBeenCalledWith({
      threadId: child,
      parentThreadId: thread,
      codex: '/fixture/codex',
      cutover,
      mode: 'baseline-child',
      sourceHint: 'subagent-start',
    })
  })

  it('asks for background recovery after a failed final upload but never when cutover is inactive', async () => {
    const args = ['--observe', '--cutover', cutover, '--codex', '/fixture/codex']
    const stdin = () => Readable.from([Buffer.from(JSON.stringify({ session_id: thread }))])
    expect(
      await runCodexThreadSync(args, stdin(), async () => ({ added: 1, pending: 1 })),
    ).toMatchObject({
      watch: [thread, cutover, '/fixture/codex'],
    })
    expect(
      await runCodexThreadSync(args, stdin(), async () => ({ reason: 'cutover-inactive' })),
    ).toMatchObject({ watch: null })
  })

  it.each([0, null])(
    'watches a successfully sent Stop whose native USD read is %s',
    async (native) => {
      const options = { home, store: { instance_id: instance }, cutover, threadId: thread }
      await syncCodexThread({ ...options, mode: 'activate' })
      await syncCodexThread({
        ...options,
        mode: 'baseline',
        sourceHint: 'startup',
        now: () => new Date(first),
        read: async () => source(),
      })
      const groups = [group('gpt-6', 20, 3, 10)]
      const sender = vi.fn(sendAll)
      const selection = ['--observe', '--cutover', cutover, '--codex', '/fixture/codex']
      const stdin = Readable.from([Buffer.from(JSON.stringify({ session_id: thread }))])
      expect(
        await runCodexThreadSync(selection, stdin, (hook) =>
          syncCodexThread({
            ...options,
            ...hook,
            now: () => new Date(second),
            read: async () => source({ groups, native }),
            send: sender,
          }),
        ),
      ).toMatchObject({
        watch: [thread, cutover, '/fixture/codex'],
        result: { added: 1, sent: 1, pending: 0, pricePending: true },
      })
      await syncCodexThread({
        ...options,
        mode: 'recover',
        now: () => new Date(third),
        read: async () => source({ groups, native: 123 }),
        send: sender,
      })
      if (native === 0) {
        expect(sender.mock.calls[1]?.[0]).toMatchObject([
          {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            threadObservation: { usdMicros: 123 },
          },
        ])
      } else {
        expect(sender).toHaveBeenCalledTimes(1)
      }
      expect(
        await syncCodexThread({
          ...options,
          mode: 'recover',
          now: () => new Date('2026-12-17T07:03:00.000Z'),
          read: async () => source({ groups, native: 123 }),
          send: sender,
        }),
      ).toMatchObject({ added: 0, sent: 0 })
    },
  )
})

describe('Codex threads opened under the active cutover', () => {
  let home: string
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'ts-codex-opening-'))
  })
  afterEach(async () => {
    await rm(home, { recursive: true, force: true })
  })
  const sendAll = vi.fn(async (records, { onAcknowledged }) => {
    for (const row of records) await onAcknowledged(row)
    return records.length
  })
  const created = '2026-12-17T06:55:00.000Z'
  const activatedBefore = Date.parse('2026-12-17T06:50:00.000Z')
  const activatedAfter = Date.parse('2026-12-17T06:58:00.000Z')
  const turn = [group('gpt-6', 13_699, 5, 0)]
  const enterprise = (groups = turn, native: number | null = 27_448) =>
    source({ firstAt: created, threadSource: 'vscode', groups, native, estimated: 0, credits: 0 })

  async function run(mode: string, at: string, read: () => Promise<unknown>, extra = {}) {
    return syncCodexThread({
      mode, threadId: thread, store: { instance_id: instance }, cutover, codex: '/fixture/codex',
      home, send: sendAll, now: () => new Date(at), read: read as never, ...extra,
    })
  }

  it('prices the first turn of a thread created after activation when the first prompt comes late', async () => {
    await run('activate', first, async () => ({}))
    expect(await run('baseline', first, async () => enterprise([], null),
      { sourceHint: 'startup', activatedAt: activatedBefore })).toMatchObject({ added: 0 })
    const sent = sendAll.mock.calls.length
    expect(await run('observe', second, async () => enterprise(), { activatedAt: activatedBefore }))
      .toMatchObject({ added: 1, sent: 1 })
    expect(sendAll.mock.calls[sent]?.[0]).toMatchObject([{
      inputTokens: 13_699, outputTokens: 5,
      threadObservation: { usdMicros: 27_448, costSource: 'native-usd', previousObservedAt: first },
    }])
  })

  it('never books an Enterprise estimate of zero as the price of a turn', async () => {
    await run('activate', first, async () => ({}))
    await run('baseline', first, async () => enterprise([], null),
      { sourceHint: 'startup', activatedAt: activatedAfter })
    const sent = sendAll.mock.calls.length
    await run('observe', second, async () => enterprise(), { activatedAt: activatedAfter })
    const [record] = sendAll.mock.calls[sent]?.[0] ?? []
    expect(record?.inputTokens).toBe(13_699)
    expect(record?.threadObservation).not.toMatchObject({ usdMicros: 0 })
  })

  it('counts the first turn from creation when the opening read failed', async () => {
    await run('activate', first, async () => ({}))
    expect(await run('baseline', first, async () => ({ reason: 'thread-unavailable' }),
      { sourceHint: 'startup', activatedAt: activatedBefore })).toMatchObject({ reason: 'thread-unavailable' })
    const sent = sendAll.mock.calls.length
    expect(await run('observe', second, async () => enterprise(), { activatedAt: activatedBefore }))
      .toMatchObject({ added: 1 })
    expect(sendAll.mock.calls[sent]?.[0]).toMatchObject([{
      inputTokens: 13_699,
      threadObservation: { usdMicros: 27_448, previousObservedAt: created },
    }])
  })

  it.each([
    ['a thread created before activation', 'startup', activatedAfter],
    ['a fork that can carry inherited usage', 'fork', activatedBefore],
  ])('baselines %s after a failed opening read', async (_label, sourceHint, activatedAt) => {
    await run('activate', first, async () => ({}))
    await run('baseline', first, async () => ({ reason: 'thread-unavailable' }), { sourceHint, activatedAt })
    const fork = source({ firstAt: created, threadSource: 'vscode', groups: turn, native: 27_448,
      forkedFromId: child })
    const reading = sourceHint === 'fork' ? fork : enterprise()
    expect(await run('observe', second, async () => reading, { activatedAt }))
      .toMatchObject({ added: 0, reason: 'baseline-gap' })
  })

  it('reports hook trust with the local status when given the Codex path', async () => {
    await run('activate', first, async () => ({}))
    const hooks = vi.fn(async () => ({ events: { stop: 'modified' } }))
    expect(await run('status', first, async () => ({}), { hooks })).toMatchObject({
      active: true, hooks: { events: { stop: 'modified' } },
    })
    expect(hooks).toHaveBeenCalledWith('/fixture/codex', { home, cutover })
  })
})
