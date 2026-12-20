// @vitest-environment node
import { describe, it, expect } from 'vitest'
import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import {
  ALWAYS_EDITABLE,
  CampaignBody,
  LOCKED_ONCE_STARTED,
  changedFields,
  inputOf,
  judgePatch,
  mergePatch,
  removeAnnotation,
  type CampaignField,
} from '../../../server/finops/campaign-store'
import type { CampaignRow } from '../../../server/finops/campaign-rows'
import { CampaignPatch } from '../../../shared/schemas/finops-campaign'
import { resolveServerClock } from '../../../shared/reports/clock'

const OWNER = '9a1e0000-0000-4000-8000-000000000021'
const OTHER = '9a1e0000-0000-4000-8000-000000000022'
const UNIT = '9a1e0000-0000-4000-8000-000000000023'

const START = '2026-11-10'

const row = (over: Partial<CampaignRow> = {}): CampaignRow => ({
  id: '9a1e0000-0000-4000-8000-000000000020',
  name: 'Route routine work',
  ask: 'Use Sonnet for routine edits.',
  ownerTeammateId: OWNER,
  lever: 'R1',
  measure: 'frontier-share',
  targetValue: 0.4,
  targetDay: 60,
  startDay: START,
  decisionDay: '2027-01-09',
  audience: { kind: 'organisation' },
  archivedAt: null,
  archivedBy: null,
  createdBy: OWNER,
  createdAt: '2026-11-01T09:30:00.000Z',
  updatedAt: '2026-11-01T09:30:00.000Z',
  ...over,
})

const CHANGE: Record<CampaignField, CampaignPatch> = {
  name: { name: 'Sonnet for routine work' },
  ask: { ask: 'Keep Opus for design work.' },
  ownerTeammateId: { ownerTeammateId: OTHER },
  lever: { lever: 'R9', measure: 'subagent-frontier-share' },
  measure: { measure: 'cost-per-active-day', target: { value: 12, byDay: 60 } },
  target: { target: { value: 0.3, byDay: 60 } },
  startDay: { startDay: '2026-11-09' },
  decisionDay: { decisionDay: '2027-01-20' },
  audience: { audience: { kind: 'unit', unitId: UNIT } },
}

describe('campaign patch: what changed', () => {
  it('counts a field only when its value differs, comparing the target and the audience by value', () => {
    const before = inputOf(row())
    expect(
      changedFields(before, {
        name: before.name,
        target: { value: 0.4, byDay: 60 },
        audience: { kind: 'organisation' },
        startDay: START,
      }),
    ).toEqual([])
    expect(changedFields(before, { target: { value: 0.4, byDay: 90 } })).toEqual(['target'])
    expect(changedFields(before, { audience: { kind: 'unit', unitId: UNIT } })).toEqual(['audience'])
  })

  it('merges the patch over the stored campaign and keeps the fields it leaves out', () => {
    const merged = mergePatch(inputOf(row()), { name: 'New name', target: { value: 0.2, byDay: 90 } })
    expect(merged).toMatchObject({
      name: 'New name',
      target: { value: 0.2, byDay: 90 },
      lever: 'R1',
      measure: 'frontier-share',
      startDay: START,
      audience: { kind: 'organisation' },
    })
  })

  it('validates the merged campaign, not the patch alone: a measure that does not fit the stored lever is 422', () => {
    const v = judgePatch(row(), { measure: 'cache-reuse' }, '2026-11-01')
    expect(v).toMatchObject({ ok: false, status: 422 })
    expect(v.ok ? [] : v.issues?.map((i) => i.path[0])).toEqual(['measure'])
  })

  it('refuses a decision day before the target checkpoint after merging a later target day', () => {
    const v = judgePatch(row(), { target: { value: 0.4, byDay: 90 } }, '2026-11-01')
    expect(v).toMatchObject({ ok: false, status: 422 })
    expect(v.ok ? [] : v.issues?.map((i) => i.path[0])).toEqual(['decisionDay'])
  })

  it('refuses a share target above 1 when the merged measure is a share', () => {
    const v = judgePatch(row(), { target: { value: 1.5, byDay: 60 } }, '2026-11-01')
    expect(v).toMatchObject({ ok: false, status: 422 })
  })

  it('accepts a whole-form patch that repeats every stored value after the start, with nothing changed', () => {
    const v = judgePatch(row(), inputOf(row()), '2026-12-01')
    expect(v).toMatchObject({ ok: true, changed: [], started: true })
  })
})

describe('campaign patch: locks by field, start and archive', () => {
  const TODAY = { 'before start': '2026-11-09', 'on the start day': START, 'after start': '2026-12-01' } as const
  const fields = [...ALWAYS_EDITABLE, ...LOCKED_ONCE_STARTED] as CampaignField[]

  it('answers the whole table: archived refuses everything, a started campaign refuses its locked fields, the rest pass', () => {
    const table: string[] = []
    for (const field of fields) {
      for (const [when, today] of Object.entries(TODAY)) {
        for (const archived of [false, true]) {
          const v = judgePatch(
            row({ archivedAt: archived ? '2026-11-20T00:00:00.000Z' : null, archivedBy: archived ? OWNER : null }),
            CHANGE[field],
            today,
          )
          const verdict = v.ok ? 'ok' : `${v.status} ${v.title}`
          table.push(`${field} | ${when} | ${archived ? 'archived' : 'active'} | ${verdict}`)
        }
      }
    }
    const expected = fields.flatMap((field) =>
      Object.keys(TODAY).flatMap((when) => {
        const locked = (LOCKED_ONCE_STARTED as readonly string[]).includes(field) && when !== 'before start'
        return [
          `${field} | ${when} | active | ${locked ? '409 Campaign already started' : 'ok'}`,
          `${field} | ${when} | archived | 409 Campaign archived`,
        ]
      }),
    )
    expect(table).toEqual(expected)
  })

  it('names the locked fields and the start day in the refusal', () => {
    const v = judgePatch(row(), { startDay: '2026-11-11', decisionDay: '2027-01-20', name: 'x' }, '2026-12-01')
    expect(v).toMatchObject({ ok: false, status: 409, fields: ['startDay', 'decisionDay'] })
    expect(v.ok ? '' : v.detail).toBe(
      'The campaign started on 2026-11-10, so its start day and decision day can no longer change. Its name, ask and owner still can.',
    )
  })
})

describe('campaign request bodies', () => {
  it('reads a body that breaks a shape rule, so the store answers 422 rather than a 400', () => {
    const body = {
      name: 'Route routine work',
      ask: 'Use Sonnet.',
      ownerTeammateId: OWNER,
      lever: 'R1',
      measure: 'cache-reuse',
      target: { value: 0.4, byDay: 60 },
      startDay: START,
      decisionDay: '2026-11-20',
      audience: { kind: 'organisation' },
    }
    expect(CampaignBody.safeParse(body).success).toBe(true)
    expect(CampaignBody.safeParse({ ...body, lever: 'R7' }).success).toBe(false)
  })

  it('refuses an empty patch and an unknown audience kind as malformed', () => {
    expect(CampaignPatch.safeParse({}).success).toBe(false)
    expect(CampaignPatch.safeParse({ audience: { kind: 'team' } }).success).toBe(false)
    expect(CampaignPatch.safeParse({ name: 'ok' }).success).toBe(true)
  })

  it('reads a patch that breaks a shape rule, so the store answers 422 on the merged campaign rather than a 400', () => {
    const patch = { lever: 'R3', measure: 'frontier-share' }
    expect(CampaignPatch.safeParse(patch).success).toBe(true)
    const v = judgePatch(row(), CampaignPatch.parse(patch), '2026-11-01')
    expect(v).toMatchObject({ ok: false, status: 422 })
  })

  it('compares a target sent back at its stored precision as unchanged', () => {
    const stored = row({ targetValue: 0.123456 })
    expect(changedFields(inputOf(stored), CampaignPatch.parse({ target: { value: 0.123456, byDay: 60 } }))).toEqual([])
  })
})

describe('removing a note', () => {
  const NOTE = '9a1e0000-0000-4000-8000-000000000031'
  const CAMPAIGN = '9a1e0000-0000-4000-8000-000000000032'
  const writer = { teammateId: OWNER, ipAddress: null, userAgent: null, clock: resolveServerClock(new Date('2026-12-20T05:00:00Z')) }
  const dialect = new PgDialect()

  // why(invariant): each statement's rows are served in order and its SQL kept, so the test reads the order the removal locks, rechecks and deletes in.
  function fakeDb(answers: Record<string, unknown>[][]) {
    const statements: string[] = []
    const audits: { payload: unknown }[] = []
    const db = {
      execute: async (q: SQL) => {
        statements.push(dialect.sqlToQuery(q).sql.replace(/\s+/g, ' ').trim())
        return answers.shift() ?? []
      },
      insert: () => ({
        values: (v: { payload: unknown }) => {
          audits.push(v)
          return { returning: async () => [{ id: '9a1e0000-0000-4000-8000-000000000033' }] }
        },
      }),
    }
    return { db: db as unknown as Parameters<typeof removeAnnotation>[0], statements, audits }
  }

  const NOTE_LOCK = /^SELECT a\.title, a\.campaign_id::text AS campaign_id FROM finops_annotation a WHERE a\.id = \$1::uuid FOR UPDATE$/
  const CAMPAIGN_LOCK = /FROM finops_campaign WHERE id = \$1::uuid FOR SHARE$/
  const DELETE_NOTE = 'DELETE FROM finops_annotation WHERE id = $1::uuid'

  it('locks the note, then locks and rechecks its campaign, and only then deletes', async () => {
    const f = fakeDb([[{ title: 'Price change', campaign_id: CAMPAIGN }], [{ name: 'Route routine work', archived: false }], []])
    expect(await removeAnnotation(f.db, NOTE, writer)).toEqual({ id: NOTE, removed: true })
    expect(f.statements).toHaveLength(3)
    expect(f.statements[0]).toMatch(NOTE_LOCK)
    expect(f.statements[1]).toMatch(CAMPAIGN_LOCK)
    expect(f.statements[2]).toBe(DELETE_NOTE)
    expect(f.audits.map((a) => a.payload)).toEqual([{ title: 'Price change', campaignName: 'Route routine work' }])
  })

  it('refuses with 409 and deletes nothing when the campaign read under the lock is archived', async () => {
    const f = fakeDb([[{ title: 'Price change', campaign_id: CAMPAIGN }], [{ name: 'Route routine work', archived: true }]])
    await expect(removeAnnotation(f.db, NOTE, writer)).rejects.toMatchObject({ statusCode: 409 })
    expect(f.statements).toHaveLength(2)
    expect(f.statements[1]).toMatch(CAMPAIGN_LOCK)
    expect(f.audits).toEqual([])
  })

  it('removes a note for every campaign with no campaign to lock', async () => {
    const f = fakeDb([[{ title: 'Price change', campaign_id: null }], []])
    await removeAnnotation(f.db, NOTE, writer)
    expect(f.statements).toEqual([expect.stringMatching(NOTE_LOCK), DELETE_NOTE])
    expect(f.audits.map((a) => a.payload)).toEqual([{ title: 'Price change' }])
  })
})
