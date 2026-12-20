import { MEASURE_LABELS, campaignWindows, type CampaignDetailBody, type CheckpointResult } from '#shared/finops/campaigns'
import { formatDay } from './finops-format'
import {
  AHEAD_NOTE,
  AUDIENCE_KIND_LABEL,
  EARLY_NOTE,
  GUARDRAIL_VERDICT_TEXT,
  MEMBERSHIP_NOTE,
  NO_REFERENCE_SMALL,
  NO_REFERENCE_WHOLE_ORG,
  PROJECT_AUDIENCE_NOTE,
  REFERENCE_FOOTNOTE,
  RESULT_UNKNOWN_FALLBACK,
  avoidedText,
  beforeAfterText,
  decisionText,
  guardrailText,
  guardrailVerdict,
  peopleChangedText,
  peopleWord,
  progressText,
  targetText,
} from './finops-campaign'

function checkpointLine(cp: CheckpointResult, audience: string, reference: string | null): string {
  const head = `Day ${cp.day} (${formatDay(cp.date)}${cp.early ? ', early' : ''})`
  if (!cp.reached) return `${head}: ahead. ${AHEAD_NOTE}`
  const parts: string[] = []
  if (cp.primary) {
    parts.push(`${audience} ${beforeAfterText(cp.primary.measure, cp.primary.audience)}`)
    if (cp.primary.rest && reference) parts.push(`${reference} ${beforeAfterText(cp.primary.measure, cp.primary.rest)}`)
  } else {
    parts.push('no usage to measure in the window')
  }
  const sentences = [`${head}: ${parts.join('; ')}.`]
  if (cp.targetMet !== null) sentences.push(cp.targetMet ? 'Target met.' : 'Target not met.')
  sentences.push(`${avoidedText(cp).replace(/^a/, 'A')}.`)
  if (cp.peopleChanged) sentences.push(`${peopleChangedText(cp.peopleChanged)}.`)
  if (cp.early) sentences.push(EARLY_NOTE)
  return sentences.join(' ')
}

export function campaignSummaryText(body: CampaignDetailBody): string {
  const { campaign: c, result: r } = body
  const audience = r ? r.audience.name : AUDIENCE_KIND_LABEL[c.audience.kind]
  const reference = r?.reference?.name ?? null
  const dayIndex = campaignWindows(c.startDay, body.clock.settledThrough).dayIndex
  const lines: string[] = [c.name]
  if (c.ask) lines.push(`What it asks: ${c.ask}`)
  lines.push(`Lever: ${c.lever} ${c.leverName}`)
  if (r) {
    lines.push(
      `Audience: ${audience}, ${peopleWord(r.audience.members)}${r.audience.kind === 'project' ? ` (${PROJECT_AUDIENCE_NOTE})` : ''}`,
    )
    if (r.reference) lines.push(`Reference: ${r.reference.name}, ${peopleWord(r.reference.members)}`)
    else lines.push(r.audience.kind === 'organisation' ? NO_REFERENCE_WHOLE_ORG : NO_REFERENCE_SMALL)
  } else {
    lines.push(`Audience: ${audience}`)
  }
  lines.push(`Owner: ${c.owner.name}`)
  lines.push(`Started: ${formatDay(c.startDay)}, ${progressText(dayIndex, c.startDay)}`)
  lines.push(`Target: ${targetText(c.measure, c.target)}`)
  lines.push(`Decision: ${decisionText(c)}`)
  lines.push(`Measures: ${[c.measure, ...(c.secondMeasure ? [c.secondMeasure] : [])].map((m) => MEASURE_LABELS[m]).join('; ')}`)
  if (!r) {
    if (c.archivedAt) lines.push(`Archived: ${formatDay(c.archivedAt.slice(0, 10))}`)
    lines.push('', body.resultUnknown ?? RESULT_UNKNOWN_FALLBACK)
    return lines.join('\n')
  }
  lines.push(`Worked out through ${formatDay(r.computedThrough)} (UTC days)`)
  if (c.archivedAt) lines.push(`Archived: figures as of ${formatDay(c.archivedAt.slice(0, 10))}`)
  lines.push('', 'Checkpoints')
  for (const cp of r.checkpoints) lines.push(checkpointLine(cp, audience, reference))
  const second = r.current?.second
  if (second) {
    const rest = second.rest && reference ? `; ${reference} ${beforeAfterText(second.measure, second.rest)}` : ''
    lines.push('', `Second measure, ${MEASURE_LABELS[second.measure]}: ${audience} ${beforeAfterText(second.measure, second.audience)}${rest}.`)
  }
  const verdict = guardrailVerdict(r.guardrail)
  lines.push('', `Guardrail: ${guardrailText(r.guardrail)}${verdict ? ` ${GUARDRAIL_VERDICT_TEXT[verdict]}` : ''}`)
  lines.push('', REFERENCE_FOOTNOTE, MEMBERSHIP_NOTE)
  return lines.join('\n')
}
