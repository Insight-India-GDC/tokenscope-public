import { z } from 'zod'
import { ACTIVITY_LABEL_MAX, displayText } from '../schemas/display-text'

export const WORK_SOURCES = ['person', 'orchestrator', 'assistant', 'detection'] as const
export type WorkSource = (typeof WORK_SOURCES)[number]

export const WORK_SOURCE_RANK: Record<WorkSource, number> = { person: 4, orchestrator: 3, assistant: 2, detection: 1 }

export const OPT_IN_WORK_SOURCES = ['assistant', 'detection'] as const satisfies readonly WorkSource[]
export type OptInWorkSource = (typeof OPT_IN_WORK_SOURCES)[number]

export const WORK_SOURCE_SWITCH_KEYS = {
  assistant: 'work.assistant_source',
  detection: 'work.detection_source',
} as const satisfies Record<OptInWorkSource, string>

export const DETECTION_ON_FROM_KEY = 'work.detection_on_from'
export const STRETCH_TOO_LATE_CODE = 'stretch-too-late'
export const REPO_FINGERPRINT_RE = /^[0-9a-f]{64}$/

export const WORK_ITEM_MAX = 120
export const USE_CASE_LABEL_MAX = 64
export const STRETCH_MAX_BACKDATE_MS = 24 * 60 * 60 * 1000
export const STRETCH_MAX_PERSON_BACKDATE_MS = 7 * 24 * 60 * 60 * 1000
export const STRETCH_MAX_SKEW_MS = 5 * 60 * 1000
export const STRETCH_UNPLACED_TTL_DAYS = 30

export const REWORK_ACTIVITY = 'rework'
export const RELEASE_ACTIVITY = 'release'
export const REWORK_WARN_SHARE = 0.2

export const UNSPECIFIED_USE_CASE = 'unspecified'

export const SetWorkBody = z
  .object({
    session_id: z.string().trim().min(1).max(256),
    activity: displayText(ACTIVITY_LABEL_MAX, { trim: true }).nullable().optional(),
    work_item: displayText(WORK_ITEM_MAX, { trim: true }).nullable().optional(),
    use_case: displayText(USE_CASE_LABEL_MAX, { trim: true }).nullable().optional(),
    from: z.string().datetime({ offset: true }).optional(),
    repo: z.string().regex(REPO_FINGERPRINT_RE).optional(),
    source: z.enum(WORK_SOURCES),
    delivered: z.boolean().optional(),
  })
  .strict()
  .refine((b) => b.activity !== undefined || (b.delivered === true && !!b.work_item), {
    message: 'activity is required unless the call marks a work item delivered',
    path: ['activity'],
  })
  // why(invariant): detection says "unclassified from here" with a null activity when a step matched no rule, so a stretch never runs on past the work it named; a person, orchestrator or assistant always names the activity.
  .refine((b) => b.activity !== null || (b.source === 'detection' && !b.use_case && b.delivered !== true), {
    message: 'only detection may send a null activity, with no use case',
    path: ['activity'],
  })
export type SetWorkBody = z.infer<typeof SetWorkBody>

export const SET_WORK_NOT_APPLIED = ['overruled', 'source-off', 'opted-out'] as const
export type SetWorkNotApplied = (typeof SET_WORK_NOT_APPLIED)[number]

export interface SetWorkResult {
  applied: boolean
  repeat?: boolean
  reason?: SetWorkNotApplied
  current_source?: WorkSource
  stretch?: {
    id: string
    session_id: string
    activity: string | null
    use_case: string | null
    work_item: string | null
    source: WorkSource
    from: string
  }
  placed_rows?: number
  delivered?: boolean
}

export interface WorkSourceSettings {
  assistant: { org_on: boolean; opted_out: boolean; effective: boolean }
  detection: { org_on: boolean; opted_out: boolean; effective: boolean; on_from: string | null }
}

export const WorkSourcePreferenceBody = z
  .object({
    assistant_off: z.boolean().optional(),
    detection_off: z.boolean().optional(),
  })
  .strict()
  .refine((b) => b.assistant_off !== undefined || b.detection_off !== undefined, {
    message: 'name at least one source',
  })
export type WorkSourcePreferenceBody = z.infer<typeof WorkSourcePreferenceBody>
