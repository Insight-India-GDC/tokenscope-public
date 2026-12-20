import { buildCodexUsageRecord, timestampNanos } from './codex-usage.mjs'
import { threadHash } from './codex-thread-source.mjs'

const ZERO_TOKENS = [0, 0, 0]
const MIXED_MODEL = 'codex-mixed-models'
const COUNTERS = ['nativeUsd', 'estimatedUsd', 'credits']

function emptyThread(snapshot) {
  return (
    snapshot.models.every(([, values]) => values.every((n) => n === 0)) &&
    COUNTERS.every((key) => snapshot[key] === null || snapshot[key] === 0)
  )
}

// why(provider): Codex fires SessionStart at the first prompt, which can be minutes after the thread was created, so a thread created after this cutover was activated is new as well.
function openedFresh(source, observedAt, sourceHint, bornAfterCutover) {
  const { createdAt, noFork, verifiedFork, verifiedChild } = source
  const elapsed = Date.parse(observedAt) - createdAt * 1000
  return (
    createdAt !== null &&
    elapsed >= 0 &&
    (elapsed <= 30_000 || bornAfterCutover === true) &&
    ((['startup', 'clear'].includes(sourceHint) && noFork) ||
      (sourceHint === 'fork' && verifiedFork) ||
      (sourceHint === 'subagent-start' && verifiedChild))
  )
}

// why(provider): a new thread whose opening read failed already holds its first turn when it is first read; a fork's first reading can include inherited usage, so only a new or spawned thread opens at zero from its creation time.
export function openingFromCreation(source, observedAt, sourceHint, bornAfterCutover) {
  if (bornAfterCutover !== true || sourceHint === 'fork') return null
  if (!openedFresh(source, observedAt, sourceHint, bornAfterCutover)) return null
  const openedAt = new Date(source.createdAt * 1000).toISOString()
  if (Date.parse(openedAt) >= Date.parse(observedAt)) return null
  return {
    accountKey: source.snapshot.accountKey,
    models: [],
    nativeUsd: null,
    estimatedUsd: null,
    credits: null,
    nativeNeedsBaseline: false,
    estimateNeedsBaseline: false,
    creditsNeedBaseline: false,
    zeroOpening: true,
    observedAt: openedAt,
    pendingNative: false,
    pendingEstimate: false,
  }
}

export function isEmptyThread(snapshot) {
  return emptyThread(snapshot)
}

export function baselineThreadSnapshot(source, observedAt, sourceHint, previous, bornAfterCutover = false) {
  const { snapshot } = source
  const fresh = openedFresh(source, observedAt, sourceHint, bornAfterCutover)
  const sameAccount = previous?.accountKey === snapshot.accountKey ? previous : undefined
  const native = compareMoney(sameAccount?.nativeUsd ?? null, snapshot.nativeUsd, false)
  const estimated = compareMoney(sameAccount?.estimatedUsd ?? null, snapshot.estimatedUsd, false)
  const credits = compareMoney(sameAccount?.credits ?? null, snapshot.credits, false)
  return {
    ...snapshot,
    models: sameAccount ? modelDifferences(sameAccount.models, snapshot.models, false).models : snapshot.models,
    nativeUsd: native.value,
    estimatedUsd: estimated.value,
    credits: credits.value,
    nativeNeedsBaseline: native.needsBaseline,
    estimateNeedsBaseline: estimated.needsBaseline,
    creditsNeedBaseline: credits.needsBaseline,
    zeroOpening: fresh && !sameAccount && emptyThread(snapshot),
    observedAt,
    pendingNative: sameAccount?.pendingNative ?? false,
    pendingEstimate: sameAccount?.pendingEstimate ?? false,
    pricedUsdSource: sameAccount?.pricedUsdSource,
  }
}

function compare(prior, next, opening) {
  if (next === null) return { value: null, delta: null, gap: prior !== null }
  const base = prior ?? (opening ? 0 : null)
  if (base === null) return { value: next, delta: null, gap: next > 0 }
  if (next < base) return { value: prior, delta: null, gap: true, reset: true }
  return { value: next, delta: next - base, gap: false }
}

function compareMoney(prior, next, opening, needsBaseline = false) {
  const comparison = compare(prior, next, opening)
  return {
    ...comparison,
    value: comparison.value ?? prior,
    // why(provider): a retained balance is a high-water mark. Its increase cannot be dated by an observation that omitted it.
    delta: needsBaseline ? null : comparison.delta,
    gap: needsBaseline || comparison.gap,
    needsBaseline: comparison.reset === true || (next === null && prior !== null),
    advanced: next !== null && next > (prior ?? 0),
  }
}

function modelDifferences(before, after, zeroOpening) {
  const current = new Map(after)
  const prior = new Map(before)
  const models = []
  const records = []
  const disrupted = before.some(([name, counts]) => {
    const next = current.get(name)
    return !next || counts.some((value, i) => value !== null && next[i] !== null && next[i] < value)
  })
  let gap = disrupted
  for (const name of [...new Set([...prior.keys(), ...current.keys()])].sort()) {
    const old = prior.get(name)
    const next = current.get(name)
    if (!next) {
      models.push([name, old])
      gap = true
      continue
    }
    const cells = next.map((n, i) =>
      compare(old ? old[i] : disrupted ? null : 0, n, zeroOpening && !disrupted),
    )
    const delta = cells.map(({ delta }) => delta ?? 0)
    models.push([name, cells.map(({ value }, i) => value ?? old?.[i] ?? null)])
    if (delta.some((n) => n > 0)) records.push([name, delta])
    gap ||= cells.some((cell) => cell.gap)
  }
  return { models, records, gap }
}

export function advanceThreadSnapshot({
  threadId,
  attributionThreadId = threadId,
  projectCodeHash,
  cutover,
  previous,
  snapshot,
  observedAt,
}) {
  const ts = timestampNanos(observedAt)
  if (ts === null || ts <= timestampNanos(previous.observedAt))
    return { reason: 'observation-stale' }
  if (snapshot.accountKey !== previous.accountKey) return { reason: 'account-changed' }

  const tokens = modelDifferences(previous.models, snapshot.models, previous.zeroOpening)
  const native = compareMoney(previous.nativeUsd, snapshot.nativeUsd, previous.zeroOpening, previous.nativeNeedsBaseline)
  const estimated = compareMoney(previous.estimatedUsd, snapshot.estimatedUsd, previous.zeroOpening, previous.estimateNeedsBaseline)
  const credits = compareMoney(previous.credits, snapshot.credits, previous.zeroOpening, previous.creditsNeedBaseline)

  const hasDelta = tokens.records.length > 0
  const pricedSource = previous.pricedUsdSource
  const hasProviderPrice = pricedSource === 'native-usd' || pricedSource === 'estimated-usd'
  const nativeIsAlternate = pricedSource !== undefined && pricedSource !== 'native-usd'
  const estimateIsAlternate = pricedSource !== undefined && pricedSource !== 'estimated-usd'
  const switchNeedsTokens = pricedSource !== undefined && (!hasDelta || tokens.gap)
  const holdNative = native.advanced && (previous.pendingNative || (switchNeedsTokens && nativeIsAlternate))
  const holdEstimate = estimated.advanced && (previous.pendingEstimate || (switchNeedsTokens && estimateIsAlternate))
  const blockNative = holdNative || (previous.pendingNative && nativeIsAlternate)
  const blockEstimate = holdEstimate || (previous.pendingEstimate && estimateIsAlternate)
  const sources = pricedSource === 'estimated-usd' ? [estimated, native] : [native, estimated]
  const comparable = sources.filter((counter) => counter === native ? !blockNative : !blockEstimate)
  // why(provider): Enterprise threads report estimatedUsageUsdMicros as 0 beside native USD, so that zero is not an estimate of the turn.
  const reported = (counter) => counter.delta !== null &&
    !(counter === estimated && hasDelta && counter.delta === 0 && !counter.value && native.value !== null)
  const available = comparable.find((counter) => reported(counter) &&
    (counter.delta > 0 || (!(holdNative || holdEstimate) || hasProviderPrice)))
  const usd = available?.delta ?? null
  const pricingHeld = usd === null && Boolean(holdNative || holdEstimate || hasProviderPrice)
  const costSource = available === native ? 'native-usd' : 'estimated-usd'
  const usesRateCard = hasDelta && usd === null && !pricingHeld
  const moneyChanged = (usd ?? 0) > 0 || (credits.delta ?? 0) > 0
  const gap =
    tokens.gap ||
    native.reset ||
    estimated.reset ||
    credits.gap ||
    pricingHeld ||
    (native.gap && estimated.delta === null) ||
    (estimated.gap && native.delta === null)
  // why(provider): an alternate counter must settle with no new tokens before its next increase can price a turn.
  const settled = (counter) => counter.delta === 0 && counter.value > 0 && !hasDelta && !tokens.gap
  const next = {
    ...snapshot,
    models: tokens.models,
    nativeUsd: native.value,
    estimatedUsd: estimated.value,
    credits: credits.value,
    nativeNeedsBaseline: native.needsBaseline,
    estimateNeedsBaseline: estimated.needsBaseline,
    creditsNeedBaseline: credits.needsBaseline,
    observedAt,
    zeroOpening: previous.zeroOpening && emptyThread(snapshot),
    pendingNative: usesRateCard || (available === estimated && usd > 0) ||
      (nativeIsAlternate && switchNeedsTokens && native.advanced) ||
      Boolean(previous.pendingNative && !settled(native)),
    pendingEstimate: usesRateCard || (available === native && usd > 0) ||
      (estimateIsAlternate && switchNeedsTokens && estimated.advanced) ||
      Boolean(previous.pendingEstimate && !settled(estimated)),
    pricedUsdSource: usesRateCard ? 'rate-card' : usd > 0 ? costSource : previous.pricedUsdSource,
  }
  if (!hasDelta && !moneyChanged) return { next, records: [], gap: Boolean(gap) }

  const measuredRecords = tokens.records
  const modelNames = measuredRecords.map(([name]) => name)
  const allNames = snapshot.models.map(([name]) => name)
  const usdCarrier =
    modelNames.length === 1 && !tokens.gap
      ? modelNames[0]
      : modelNames.length > 1 || allNames.length > 1
        ? MIXED_MODEL
        : (allNames[0] ?? 'unknown')
  const carrier = usd === null ? (modelNames[0] ?? usdCarrier) : usdCarrier
  const entries = new Map(measuredRecords)
  if (moneyChanged && !entries.has(carrier)) entries.set(carrier, ZERO_TOKENS)
  const interval = threadHash(['codex-thread-interval-v1', cutover, threadId, previous, next])
  const records = []
  for (const [model, [input, output, cache]] of entries) {
    const record = buildCodexUsageRecord({
      threadId: attributionThreadId,
      model,
      timeUnixNano: ts,
      sourceId: threadHash([interval, model]),
      inputTokens: input + cache,
      outputTokens: output,
      cacheReadTokens: cache,
      projectCodeHash,
    })
    if (!record) return { reason: 'measurement-invalid' }
    record.threadObservation = {
      previousObservedAt: previous.observedAt,
      ...(usd === null ? {} : { usdMicros: model === carrier ? usd : 0, costSource }),
      ...(pricingHeld ? { pricingHeld: true } : {}),
      ...(model === carrier && (credits.delta ?? 0) > 0 ? { creditMicros: credits.delta } : {}),
    }
    records.push(record)
  }
  return { next, records, gap: Boolean(gap), pricePending: usd === null || usd === 0 }
}
