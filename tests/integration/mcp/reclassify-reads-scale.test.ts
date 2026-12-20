// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sql, type SQL } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { listRecentSessions } from '../../../server/mcp/reclassify'
import { sessionDays } from '../../../server/usage/archive-guard'
import { resolveServerClock } from '../../../shared/reports/clock'
import type { InRls } from '../../../server/mcp/assistant-work'

let t: TestDb

const id = (n: number) => `9a1e0000-0000-4000-8000-${String(n).padStart(12, '0')}`
const R1 = id(0xa1)
const BU1 = id(0xb1)
const ME = id(0xc1)
const INST = id(0xd1)
const INST_NO_SESSION = id(0xd2)
const HISTORY = 3000

interface PlanNode {
  'Relation Name'?: string
  'Index Name'?: string
  'Actual Rows'?: number
  'Actual Loops'?: number
  'Rows Removed by Filter'?: number
  'Rows Removed by Index Recheck'?: number
  Plans?: PlanNode[]
}

function ledgerRowsTouched(n: PlanNode): number {
  const own = (n['Relation Name'] ?? n['Index Name'])?.startsWith('attribution_record')
    ? ((n['Actual Rows'] ?? 0) + (n['Rows Removed by Filter'] ?? 0) + (n['Rows Removed by Index Recheck'] ?? 0)) * (n['Actual Loops'] ?? 1)
    : 0
  return own + (n.Plans ?? []).reduce((s, c) => s + ledgerRowsTouched(c), 0)
}

// why(perf): the ledger is partitioned by month, so a scan names a partition (attribution_record_2026_12) and every one is counted. Every statement is first run under EXPLAIN ANALYZE with sequential scans off, so on a small table the planner still shows which index it can use and how many ledger rows that index makes it read.
function measuring(): { tx: (raw: unknown) => unknown; touched: number[] } {
  const touched: number[] = []
  const tx = (raw: unknown) => {
    const db = raw as {
      execute: (q: SQL) => Promise<Iterable<Record<string, unknown>>>
      transaction: <T>(fn: (sp: { execute: (q: SQL) => Promise<Iterable<Record<string, unknown>>> }) => Promise<T>) => Promise<T>
    }
    return {
      ...db,
      execute: async (q: SQL) => {
        const undo = new Error('undo the explained run')
        // why(perf): EXPLAIN ANALYZE runs a write, so it runs in a savepoint that is rolled back and the statement then runs once for real.
        await db
          .transaction(async (sp) => {
            await sp.execute(sql`SET LOCAL enable_seqscan = off`)
            const [plan] = [...(await sp.execute(sql`EXPLAIN (ANALYZE, FORMAT JSON) ${q}`))]
            touched.push(ledgerRowsTouched((plan!['QUERY PLAN'] as Array<{ Plan: PlanNode }>)[0]!.Plan))
            throw undo
          })
          .catch((e: unknown) => {
            if (e !== undo) throw e
          })
        return db.execute(q)
      },
    }
  }
  return { tx, touched }
}

beforeAll(async () => {
  t = await startTestDb()
  await t.client.unsafe(`
    INSERT INTO region (id, code, display_name) VALUES ('${R1}', 'rs1', 'Reads One');
    INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES ('${BU1}', '${R1}', 'rs1.bu'::ltree, 'rs1-bu', 'Reads BU', 'bu', true);
    INSERT INTO teammate (id, entra_oid, email, region_id, org_unit_id) VALUES ('${ME}', 'oid-rs-me', 'me@reads.test', '${R1}', '${BU1}');
    INSERT INTO instance_attestation (instance_id, principal_oid, principal_email, teammate_id, project_code_hash, raw_project_code,
       tool, session_token_hash, ts_start, region_id, org_unit_id, cost_owning_unit_id, display_name) VALUES
      ('${INST}', 'oid-rs-me', 'me@reads.test', '${ME}', 'h-rs', 'RS', 'claude-code', 'hashRS1', now() - interval '300 days', '${R1}', '${BU1}', '${BU1}', 'Laptop'),
      ('${INST_NO_SESSION}', 'oid-rs-me', 'me@reads.test', '${ME}', 'h-rs', 'RS', 'claude-code', 'hashRS2', now() - interval '300 days', '${R1}', '${BU1}', '${BU1}', 'Old laptop');
    INSERT INTO attribution_record (instance_id, claude_session_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id,
      tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event)
    SELECT '${INST}', 'rs-old-' || g, '${ME}', '${R1}', '${BU1}', '${BU1}', 'claude-code', 'claude-sonnet-4-7', 'input', 10, 0.01,
           'tier-1', 'estimated', now() - interval '30 days' - (g || ' minutes')::interval
      FROM generate_series(1, ${HISTORY}) g;
    INSERT INTO attribution_record (instance_id, claude_session_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id,
      tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event) VALUES
      ('${INST}', 'rs-recent', '${ME}', '${R1}', '${BU1}', '${BU1}', 'claude-code', 'claude-sonnet-4-7', 'input', 10, 1, 'tier-1', 'estimated', now() - interval '3 hours'),
      ('${INST}', 'rs-recent', '${ME}', '${R1}', '${BU1}', '${BU1}', 'claude-code', 'claude-sonnet-4-7', 'output', 10, 2, 'tier-1', 'estimated', now() - interval '2 days'),
      ('${INST_NO_SESSION}', NULL, '${ME}', '${R1}', '${BU1}', '${BU1}', 'claude-code', 'claude-sonnet-4-7', 'input', 10, 1, 'tier-1', 'estimated', '2026-03-04T10:00:00Z');
    ANALYZE attribution_record;
  `)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

describe('the reclassify reads stay off the person\'s history', () => {
  it('a session\'s days read its own rows, not every row the person ever had', async () => {
    const m = measuring()
    const days = await t.db.transaction(async (tx) => sessionDays(m.tx(tx) as never, ME, ['rs-recent']))
     expect(days).toHaveLength(2)
    expect(m.touched).toHaveLength(1)
    expect(m.touched[0]).toBeLessThan(50)
  })

  it('an instance key still finds only that device\'s rows that have no session, and a session on that device is not one of them', async () => {
    await t.db.transaction(async (tx) => {
      expect(await sessionDays(tx as never, ME, [INST_NO_SESSION])).toEqual(['2026-03-04'])
      expect(await sessionDays(tx as never, ME, [INST])).toEqual([])
      expect(await sessionDays(tx as never, ME, [INST_NO_SESSION.toUpperCase()])).toEqual([])
    })
  })

  it('list_recent_sessions reads the listed sessions\' rows, not the whole history', async () => {
    const m = measuring()
    const inRls = (async (fn: (tx: never) => Promise<unknown>) => t.db.transaction(async (tx) => fn(m.tx(tx) as never))) as InRls
    const out = await listRecentSessions(inRls, ME, resolveServerClock(new Date()), 7)
    expect(out.sessions.map((s) => s.session_id)).toEqual(['rs-recent'])
    expect(Number(out.sessions[0]!.cost_usd)).toBe(3)
    expect(m.touched.length).toBeGreaterThan(0)
    expect(Math.max(...m.touched)).toBeLessThan(HISTORY / 10)
  })
})
