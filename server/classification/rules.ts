import { createError } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { loadActivityVocabulary, matchActivityVocabulary } from '../utils/activity-vocabulary'
import { loadUseCaseLabels, loadUseCasesByActivity, matchUseCase } from '../work/vocabulary'
import {
  MAX_CLASSIFICATION_RULES,
  type ClassificationRuleBody,
  type ClassificationRuleRow,
} from '../../shared/classification/rules'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export function classificationProblem(status: number, title: string, detail: string): never {
  throw createError({
    statusCode: status,
    statusMessage: title,
    data: {
      type: `https://tokenscope.example.com/errors/${status === 404 ? 'not-found' : status === 409 ? 'conflict' : 'validation'}`,
      title,
      status,
      detail,
    },
  })
}

export async function listClassificationRules(tx: Tx): Promise<ClassificationRuleRow[]> {
  const rows = await tx.execute<ClassificationRuleRow>(sql`
    SELECT id::text AS id, field, match_type, pattern, activity, use_case
      FROM classification_rule
     ORDER BY sort_order, created_at, id
  `)
  return [...rows]
}

// why(invariant): writers take the table's share-row-exclusive lock, so two admins adding at once cannot pass the 200-rule limit together or give two rules one place.
async function lockRules(tx: Tx): Promise<void> {
  await tx.execute(sql`LOCK TABLE classification_rule IN SHARE ROW EXCLUSIVE MODE`)
}

export async function checkRuleLabels(
  tx: Tx,
  regionId: string,
  body: ClassificationRuleBody,
): Promise<{ activity: string; useCase: string | null }> {
  const vocab = await loadActivityVocabulary(tx, regionId)
  const activity = matchActivityVocabulary(vocab, body.activity)
  if (!activity) {
    classificationProblem(
      400,
      'Unknown activity',
      `'${body.activity}' is not an activity for your region. Valid activities: ${[...vocab.values()].join(', ')}.`,
    )
  }
  if (body.use_case === null || body.use_case === undefined) return { activity, useCase: null }
  const labels = await loadUseCaseLabels(tx, regionId, activity)
  const useCase = matchUseCase(labels, body.use_case)
  if (!useCase) {
    classificationProblem(
      400,
      'Unknown use case',
      labels.length > 0
        ? `'${body.use_case}' is not a use case of ${activity}. Valid use cases: ${labels.join(', ')}.`
        : `${activity} has no use cases; leave the use case out.`,
    )
  }
  return { activity, useCase }
}

export async function createClassificationRule(
  tx: Tx,
  regionId: string,
  teammateId: string,
  body: ClassificationRuleBody,
): Promise<ClassificationRuleRow> {
  await lockRules(tx)
  const labels = await checkRuleLabels(tx, regionId, body)
  const [counts] = await tx.execute<{ n: number; next: number }>(sql`
    SELECT count(*)::int AS n, COALESCE(max(sort_order) + 1, 0)::int AS next FROM classification_rule
  `)
  if ((counts?.n ?? 0) >= MAX_CLASSIFICATION_RULES) {
    classificationProblem(
      409,
      'Too many rules',
      `An organisation has at most ${MAX_CLASSIFICATION_RULES} rules. Remove one first.`,
    )
  }
  const [row] = await tx.execute<ClassificationRuleRow>(sql`
    INSERT INTO classification_rule (field, match_type, pattern, activity, use_case, sort_order, created_by)
    VALUES (${body.field}, ${body.match_type}, ${body.pattern}, ${labels.activity}, ${labels.useCase},
            ${counts?.next ?? 0}, ${teammateId}::uuid)
    RETURNING id::text AS id, field, match_type, pattern, activity, use_case
  `)
  return row!
}

export async function updateClassificationRule(
  tx: Tx,
  regionId: string,
  id: string,
  body: ClassificationRuleBody,
): Promise<{ before: ClassificationRuleRow; after: ClassificationRuleRow }> {
  await lockRules(tx)
  const before = (await listClassificationRules(tx)).find((r) => r.id === id)
  if (!before)
    classificationProblem(404, 'Rule not found', 'No classification rule matches that id.')
  const labels = await checkRuleLabels(tx, regionId, body)
  const [after] = await tx.execute<ClassificationRuleRow>(sql`
    UPDATE classification_rule
       SET field = ${body.field}, match_type = ${body.match_type}, pattern = ${body.pattern},
           activity = ${labels.activity}, use_case = ${labels.useCase}, updated_at = now()
     WHERE id = ${id}::uuid
     RETURNING id::text AS id, field, match_type, pattern, activity, use_case
  `)
  return { before, after: after! }
}

export async function deleteClassificationRule(tx: Tx, id: string): Promise<ClassificationRuleRow> {
  await lockRules(tx)
  const [row] = await tx.execute<ClassificationRuleRow>(sql`
    DELETE FROM classification_rule WHERE id = ${id}::uuid
    RETURNING id::text AS id, field, match_type, pattern, activity, use_case
  `)
  if (!row) classificationProblem(404, 'Rule not found', 'No classification rule matches that id.')
  return row
}

export async function reorderClassificationRules(
  tx: Tx,
  ids: string[],
): Promise<ClassificationRuleRow[]> {
  await lockRules(tx)
  const current = await listClassificationRules(tx)
  const wanted = new Set(ids)
  const same =
    wanted.size === ids.length &&
    ids.length === current.length &&
    current.every((r) => wanted.has(r.id))
  if (!same) {
    classificationProblem(
      409,
      'The rules changed',
      'The list of rules is not the one you reordered. Reload and try again.',
    )
  }
  await tx.execute(sql`
    UPDATE classification_rule r SET sort_order = o.pos, updated_at = now()
      FROM (SELECT x.id::uuid AS id, (x.ord - 1)::int AS pos
              FROM unnest(${sql.param(ids)}::text[]) WITH ORDINALITY AS x(id, ord)) o
     WHERE r.id = o.id
  `)
  return listClassificationRules(tx)
}

export async function classificationVocabulary(tx: Tx, regionId: string) {
  const activities = await loadActivityVocabulary(tx, regionId)
  const useCases = await loadUseCasesByActivity(tx, regionId)
  return [...activities.values()].map((label) => ({
    label,
    use_cases: useCases.get(label.toLowerCase()) ?? [],
  }))
}
