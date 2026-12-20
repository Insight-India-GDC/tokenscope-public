// why(security): Server-Timing carries durations and counts only, never SQL text.
import { AsyncLocalStorage } from 'node:async_hooks'
import type { H3Event } from 'h3'

export interface RequestTimingStore {
  dbMs: number
  stmts: number
  startedAt: number
  phases?: { name: string; ms: number; stmts: number }[]
  notes?: { name: string; label: string }[]
  reads?: { label: string; ms: number; bytes?: number }[]
  readCounters?: Map<string, number>
  waves?: { ms: number; sqlMs: number; reads: number; parseMs?: number; bytes?: number }[]
}

export const requestTimingStorage = new AsyncLocalStorage<RequestTimingStore>()

const phaseNameStorage = new AsyncLocalStorage<string>()

export function createRequestTimingStore(): RequestTimingStore {
  return { dbMs: 0, stmts: 0, startedAt: performance.now() }
}

export async function timePhase<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const store = requestTimingStorage.getStore()
  if (!store) return fn()
  const t0 = performance.now()
  const s0 = store.stmts
  try {
    return await phaseNameStorage.run(name, fn)
  } finally {
    ;(store.phases ??= []).push({ name, ms: performance.now() - t0, stmts: store.stmts - s0 })
  }
}

export function noteTiming(name: string, label: string): void {
  const store = requestTimingStorage.getStore()
  if (!store || !/^[a-z0-9-]+$/.test(name) || !/^[a-z0-9-]+$/.test(label)) return
  ;(store.notes ??= []).push({ name, label })
}

export function currentPhaseName(): string | undefined {
  if (!requestTimingStorage.getStore()) return undefined
  return phaseNameStorage.getStore() ?? 'other'
}

export function nextReadLabel(phase: string | undefined = currentPhaseName()): string | undefined {
  const store = requestTimingStorage.getStore()
  if (!store || phase === undefined) return undefined
  const counters = (store.readCounters ??= new Map())
  const k = (counters.get(phase) ?? 0) + 1
  counters.set(phase, k)
  return `${phase}-${k}`
}

export function recordReadTiming(label: string, ms: number, bytes?: number): void {
  const store = requestTimingStorage.getStore()
  if (!store || !/^[a-z0-9-]+$/.test(label) || !Number.isFinite(ms)) return
  const read: { label: string; ms: number; bytes?: number } = { label, ms: Math.max(0, ms) }
  if (bytes !== undefined && Number.isFinite(bytes)) read.bytes = Math.max(0, bytes)
  ;(store.reads ??= []).push(read)
}

// why(perf): a batched wave's wall time beside its SQL time (first to last in-query clock) shows what the reads don't: the server parsing and planning the statement, waiting for the connection, sending the result and parsing it here. The result's size and the time to parse it here split the last two from the rest.
export function recordWaveTiming(
  ms: number,
  sqlMs: number,
  reads: number,
  result?: { parseMs: number; bytes: number },
): void {
  const store = requestTimingStorage.getStore()
  if (!store || !Number.isFinite(ms) || !Number.isFinite(sqlMs) || !Number.isInteger(reads)) return
  const wave: { ms: number; sqlMs: number; reads: number; parseMs?: number; bytes?: number } = {
    ms: Math.max(0, ms),
    sqlMs: Math.max(0, sqlMs),
    reads,
  }
  if (result && Number.isFinite(result.parseMs) && Number.isFinite(result.bytes)) {
    wave.parseMs = Math.max(0, result.parseMs)
    wave.bytes = Math.max(0, result.bytes)
  }
  ;(store.waves ??= []).push(wave)
}

type AnyFn = (...args: unknown[]) => unknown

export function instrumentRequestClient<T extends object>(client: T): T {
  return wrapHandle(client)
}

function wrapHandle<T extends object>(handle: T): T {
  const cache = new Map<PropertyKey, AnyFn>()
  return new Proxy(handle, {
    get(target, prop) {
      if (prop === 'unsafe' || prop === 'begin' || prop === 'savepoint') {
        const original = Reflect.get(target, prop) as unknown
        if (typeof original === 'function') {
          let fn = cache.get(prop)
          if (fn === undefined) {
            fn =
              prop === 'unsafe'
                ? makeTimedUnsafe(original as AnyFn, target)
                : makeScopeWrapper(original as AnyFn, target)
            cache.set(prop, fn)
          }
          return fn
        }
      }
      return Reflect.get(target, prop)
    },
  })
}

function makeTimedUnsafe(unsafe: AnyFn, target: object): AnyFn {
  return function timedUnsafe(...args: unknown[]): unknown {
    const query = unsafe.apply(target, args)
    const store = requestTimingStorage.getStore()
    if (store !== undefined && query instanceof Promise) {
      const t0 = performance.now()
      const settle = () => {
        store.dbMs += performance.now() - t0
        store.stmts += 1
      }
      void Promise.prototype.then.call(query, settle, settle)
    }
    return query
  }
}

function makeScopeWrapper(method: AnyFn, target: object): AnyFn {
  return function wrappedScope(...args: unknown[]): unknown {
    const last = args.length - 1
    if (last >= 0 && typeof args[last] === 'function') {
      const fn = args[last] as AnyFn
      args = args.slice()
      args[last] = function wrappedScopeCallback(this: unknown, ...cbArgs: unknown[]): unknown {
        const scoped = cbArgs[0]
        if (scoped !== null && (typeof scoped === 'object' || typeof scoped === 'function')) {
          cbArgs[0] = wrapHandle(scoped as object)
        }
        return fn.apply(this, cbArgs)
      }
    }
    return method.apply(target, args)
  }
}

export function appendServerTiming(event: H3Event, component: string): void {
  if (process.env.NUXT_SERVER_TIMING === 'off') return
  const res = event.node?.res
  if (!res || res.headersSent) return
  const existing = res.getHeader('Server-Timing')
  const prefix = Array.isArray(existing)
    ? existing.join(', ')
    : existing !== undefined
      ? String(existing)
      : ''
  res.setHeader('Server-Timing', prefix.length > 0 ? `${prefix}, ${component}` : component)
}

export function wrapAppHandlerWithTiming<
  T extends (event: H3Event) => unknown,
>(handler: T): (event: H3Event) => unknown {
  return (event: H3Event) => {
    if (process.env.NUXT_SERVER_TIMING === 'off') return handler(event)
    if (!event.path?.startsWith('/api/')) return handler(event)
    const store = createRequestTimingStore()
    ;(event.context as Record<string, unknown>).__requestTiming = store
    return requestTimingStorage.run(store, () => handler(event))
  }
}

export function writeServerTiming(event: H3Event): void {
  const store =
    requestTimingStorage.getStore() ??
    ((event.context as Record<string, unknown>).__requestTiming as
      | RequestTimingStore
      | undefined)
  if (store === undefined) return
  if (!event.path?.startsWith('/api/')) return
  const appMs = performance.now() - store.startedAt
  appendServerTiming(
    event,
    `db;dur=${store.dbMs.toFixed(1)}, stmts;desc="${store.stmts}", app;dur=${appMs.toFixed(1)}`,
  )
  for (const p of store.phases ?? []) {
    appendServerTiming(event, `ph-${p.name};dur=${p.ms.toFixed(1)};desc="${p.stmts}"`)
  }
  for (const n of store.notes ?? []) {
    appendServerTiming(event, `${n.name};desc="${n.label}"`)
  }
  const kb = (bytes: number) => (bytes / 1024).toFixed(1)
  for (const r of store.reads ?? []) {
    appendServerTiming(event, `rd-${r.label};dur=${r.ms.toFixed(1)}${r.bytes === undefined ? '' : `;desc="kb ${kb(r.bytes)}"`}`)
  }
  ;(store.waves ?? []).forEach((w, i) => {
    const result = w.parseMs === undefined || w.bytes === undefined ? '' : ` parse ${w.parseMs.toFixed(1)} kb ${kb(w.bytes)}`
    appendServerTiming(event, `wv-${i + 1};dur=${w.ms.toFixed(1)};desc="sql ${w.sqlMs.toFixed(1)}${result} n${w.reads}"`)
  })
}
