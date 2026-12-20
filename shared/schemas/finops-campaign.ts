import { z } from 'zod'
import { isRealUtcDay } from './activity'
import { displayText } from './display-text'
import { shiftUtcDay } from '../reports/clock'
import { DOLLAR_LEVERS, type DollarLever } from '../finops/levers'
import {
  CAMPAIGN_CHECKPOINTS,
  CAMPAIGN_MEASURES,
  EARLY_CHECKPOINT,
  LEVER_MEASURES,
  MEASURE_UNIT,
  type CampaignMeasure,
  type CampaignTarget,
} from '../finops/campaigns'

export const CAMPAIGN_NAME_MAX = 120
export const CAMPAIGN_ASK_MAX = 280
export const ANNOTATION_TITLE_MAX = 80
export const ANNOTATION_NOTE_MAX = 280
export const MANAGER_OID_MAX = 128
export const MIN_DECISION_AFTER_START_DAYS = EARLY_CHECKPOINT
export const TARGET_VALUE_MAX = 99_999_999
export const TARGET_DECIMALS = 6

const UtcDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(isRealUtcDay, { message: 'not a real calendar day' })

const Id = z.string().uuid()

const ManagerOid = z
  .string()
  .trim()
  .min(1)
  .max(MANAGER_OID_MAX)
  .regex(/^[A-Za-z0-9._-]+$/, 'not a directory object id')

export const CampaignAudienceInput = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('organisation') }),
  z.object({ kind: z.literal('region'), regionId: Id }),
  z.object({ kind: z.literal('unit'), unitId: Id }),
  z.object({ kind: z.literal('project'), projectId: Id }),
  z.object({ kind: z.literal('group'), managerOid: ManagerOid }),
])

// why(invariant): the stored target is numeric(14,6), so a target is refused past 6 decimal places rather than rounded on write, and a value read back and sent again compares equal.
const CampaignTargetInput = z.object({
  value: z
    .number()
    .finite()
    .min(0)
    .max(TARGET_VALUE_MAX)
    .refine((v) => Number(v.toFixed(TARGET_DECIMALS)) === v, { message: `at most ${TARGET_DECIMALS} decimal places` }),
  byDay: z.literal(CAMPAIGN_CHECKPOINTS),
})

const CampaignFields = z.object({
  name: displayText(CAMPAIGN_NAME_MAX, { trim: true }),
  ask: displayText(CAMPAIGN_ASK_MAX, { trim: true }),
  ownerTeammateId: Id,
  lever: z.enum(DOLLAR_LEVERS),
  measure: z.enum(CAMPAIGN_MEASURES),
  target: CampaignTargetInput,
  startDay: UtcDay,
  decisionDay: UtcDay,
  audience: CampaignAudienceInput,
})

export interface CampaignShape {
  lever: DollarLever
  measure: CampaignMeasure
  target: CampaignTarget
  startDay: string
  decisionDay: string
}

export interface CampaignShapeIssue {
  path: Array<keyof CampaignShape | 'value'>
  message: string
}

function shapeIssues(c: Partial<CampaignShape>): CampaignShapeIssue[] {
  const issues: CampaignShapeIssue[] = []
  if (c.lever !== undefined && c.measure !== undefined) {
    const allowed = LEVER_MEASURES[c.lever]
    if (allowed && !allowed.includes(c.measure))
      issues.push({
        path: ['measure'],
        message: `lever ${c.lever} is measured by ${allowed.join(' or ')}`,
      })
  }
  if (
    c.startDay !== undefined &&
    c.decisionDay !== undefined &&
    isRealUtcDay(c.startDay) &&
    isRealUtcDay(c.decisionDay)
  ) {
    const byDay =
      c.target !== undefined && CAMPAIGN_CHECKPOINTS.includes(c.target.byDay)
        ? c.target.byDay
        : null
    const earliest = shiftUtcDay(
      c.startDay,
      Math.max(MIN_DECISION_AFTER_START_DAYS, byDay ?? MIN_DECISION_AFTER_START_DAYS),
    )
    if (c.decisionDay < earliest)
      issues.push({
        path: ['decisionDay'],
        message:
          byDay === null
            ? `the decision day must be at least ${MIN_DECISION_AFTER_START_DAYS} days after the start (${earliest} or later)`
            : `the decision day must be on or after the target checkpoint, day ${byDay} (${earliest} or later)`,
      })
  }
  if (
    c.measure !== undefined &&
    c.target !== undefined &&
    MEASURE_UNIT[c.measure] === 'share' &&
    c.target.value > 1
  )
    issues.push({ path: ['target', 'value'], message: 'a share target is between 0 and 1' })
  return issues
}

export function validateCampaignShape(c: CampaignShape): CampaignShapeIssue[] {
  return shapeIssues(c)
}

function reportShape(c: Partial<CampaignShape>, ctx: z.RefinementCtx): void {
  for (const issue of shapeIssues(c))
    ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message })
}

export const CampaignInput = CampaignFields.superRefine(reportShape)
export type CampaignInput = z.infer<typeof CampaignInput>

// why(invariant): a patch's shape rules are judged on the campaign it merges into (validateCampaignShape, a 422), so the patch itself is refused only when malformed or empty.
export const CampaignPatch = CampaignFields.partial().refine((p) => Object.values(p).some((v) => v !== undefined), {
  message: 'nothing to change',
})
export type CampaignPatch = z.infer<typeof CampaignPatch>

const OptionalNote = z
  .preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
    displayText(ANNOTATION_NOTE_MAX, { trim: true }).nullable(),
  )
  .optional()

export const AnnotationInput = z.object({
  day: UtcDay,
  title: displayText(ANNOTATION_TITLE_MAX, { trim: true }),
  note: OptionalNote,
  campaignId: Id.nullable(),
})
export type AnnotationInput = z.infer<typeof AnnotationInput>
