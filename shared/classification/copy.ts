import type { ClassificationHealthRow, ClassificationRuleBody } from './rules'
import { CLASSIFICATION_FIELD_LABEL, CLASSIFICATION_MATCH_LABEL } from './rules'

export const CLASSIFICATION_NOTICE =
  "The plugin works out the kind of work on each person's own machine, from the tools the assistant uses, command names, file paths, branch names and commit subjects. It sends only the kind of work, an optional use case, a work item such as <repository>#<number>, and a one-way fingerprint of the repository. File paths, commands, prompts and code never leave the machine. Each person can turn it off for themselves."

export function classificationDateLine(
  onFromIso: string | null,
  format: (d: Date) => string,
): string {
  return onFromIso
    ? `Auto-classification turns on ${format(new Date(onFromIso))}`
    : 'Auto-classification is on'
}

export function percentLabel(share: number | null): string {
  return share === null ? 'No spend yet' : `${Math.round(share * 100)}%`
}

export function healthMeets(
  row: ClassificationHealthRow,
  targets: { placed: number; classified: number },
) {
  return {
    placed: row.placed_share === null ? null : row.placed_share >= targets.placed,
    classified: row.classified_share === null ? null : row.classified_share >= targets.classified,
  }
}

export function ruleSentence(
  r: Pick<ClassificationRuleBody, 'field' | 'match_type' | 'pattern' | 'activity' | 'use_case'>,
): string {
  const use = r.use_case ? `, ${r.use_case}` : ''
  return `${CLASSIFICATION_FIELD_LABEL[r.field]} ${CLASSIFICATION_MATCH_LABEL[r.match_type]} ${r.pattern}: ${r.activity}${use}`
}
