// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sql, type SQL } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { fetchBudgetSpendLines } from '../../../server/usage/budget-spend-lines'

let t: TestDb

const id = (n: number) => `9a1e0000-0000-4000-8000-${String(n).padStart(12, '0')}`
const R1 = id(0xa1)
const BU1 = id(0xb1)
const ME = id(0xc1)
const INST = id(0xd1)
const PROJ = id(0xe1)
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

// why(perf): every statement is first run under EXPLAIN ANALYZE with sequential scans off (in a savepoint that is rolled back), so on a small table the planner still shows which index it can use and how many ledger rows the plan makes it read; the statement then runs once for real.
function measuring(): { tx: (raw: unknown) => unknown; touched: number[] } {
  const touched: number[] = []
  // why(invariant): the reads of one request run concurrently on one connection, which Postgres serialises; the savepoint of each explained run must not interleave with another's, so the explained runs go one at a time.
  let chain: Promise<unknown> = Promise.resolve()
  const tx = (raw: unknown) => {
    const db = raw as {
      execute: (q: SQL) => Promise<Iterable<Record<string, unknown>>>
      transaction: <T>(fn: (sp: { execute: (q: SQL) => Promise<Iterable<Record<string, unknown>>> }) => Promise<T>) => Promise<T>
    }
    return {
      ...db,
      execute: (q: SQL) => {
        const run = chain.then(() => explainedThenRun(q))
        chain = run.catch(() => undefined)
        return run
      },
    }
    async function explainedThenRun(q: SQL) {
        const undo = new Error('undo the explained run')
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
    }
  }
  return { tx, touched }
}

beforeAll(async () => {
  t = await startTestDb()
  await t.client.unsafe(`
    INSERT INTO region (id, code, display_name) VALUES ('${R1}', 'sl1', 'Lines One');
    INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES ('${BU1}', '${R1}', 'sl1.bu'::ltree, 'sl1-bu', 'Lines BU', 'bu', true);
    INSERT INTO teammate (id, entra_oid, email, region_id, org_unit_id) VALUES ('${ME}', 'oid-sl-me', 'me@lines.test', '${R1}', '${BU1}');
    INSERT INTO project (id, code, code_hash, display_name, region_id, type, cost_owning_unit_id)
      VALUES ('${PROJ}', 'SL-PROJ', 'hash-sl', 'Lines project', '${R1}', 'billable', '${BU1}');
    INSERT INTO instance_attestation (instance_id, principal_oid, principal_email, teammate_id, project_code_hash, raw_project_code,
       tool, session_token_hash, ts_start, region_id, org_unit_id, cost_owning_unit_id, display_name) VALUES
      ('${INST}', 'oid-sl-me', 'me@lines.test', '${ME}', 'h-sl', 'SL', 'claude-code', 'hashSL1', '2025-01-01', '${R1}', '${BU1}', '${BU1}', 'Laptop');
    INSERT INTO attribution_record (instance_id, claude_session_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id,
      tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event)
    SELECT '${INST}', 'sl-old-' || g, '${ME}', '${R1}', '${BU1}', '${BU1}', '${PROJ}', 'claude-code', 'claude-sonnet-4-7', 'input', 10, 0.01,
           'tier-1', 'estimated', '2026-02-01'::timestamptz + (g || ' minutes')::interval
      FROM generate_series(1, ${HISTORY}) g;
    INSERT INTO attribution_record (instance_id, claude_session_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id,
      tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event) VALUES
      ('${INST}', 'sl-may', '${ME}', '${R1}', '${BU1}', '${BU1}', '${PROJ}', 'claude-code', 'claude-sonnet-4-7', 'input', 10, 1, 'tier-1', 'estimated', '2026-05-04T10:00:00Z'),
      ('${INST}', 'sl-may', '${ME}', '${R1}', '${BU1}', '${BU1}', '${PROJ}', 'claude-code', 'claude-sonnet-4-7', 'output', 10, 2, 'tier-1', 'estimated', '2026-05-05T10:00:00Z');
    ANALYZE attribution_record;
  `)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

describe('the spend lines read the window, not the budget\'s history', () => {
  it('a month\'s lines touch the month\'s rows and the listed sessions\' rows only', async () => {
    const m = measuring()
    const out = await t.db.transaction(async (tx) =>
      fetchBudgetSpendLines(m.tx(tx) as never, PROJ, {
        window: { startIso: '2026-05-01T00:00:00.000Z', endIso: '2026-06-01T00:00:00.000Z' },
        viewerId: ME,
        selfOnly: true,
        peopleGrant: false,
        inScope: sql`TRUE`,
      }),
    )
    expect(out.lines.map((l) => l.key)).toEqual(['sl-may'])
    expect(out.lines[0]!.cost_usd).toBe('3.00')
    expect(m.touched.length).toBeGreaterThan(0)
    expect(Math.max(...m.touched)).toBeLessThan(HISTORY / 10)
  })

  it('a cut list says it is cut, and the total still covers every line', async () => {
    const out = await t.db.transaction(async (tx) =>
      fetchBudgetSpendLines(
        tx as never,
        PROJ,
        {
          window: { startIso: '2026-02-01T00:00:00.000Z', endIso: '2026-03-01T00:00:00.000Z' },
          viewerId: ME,
          selfOnly: true,
          peopleGrant: false,
          inScope: sql`TRUE`,
        },
        5,
      ),
    )
    expect(out.lines).toHaveLength(5)
    expect(out.more).toBe(true)
    expect(out.totalUsd).toBeCloseTo(HISTORY * 0.01, 2)
    expect(out.listedUsd).toBeCloseTo(0.05, 2)
  })
})
