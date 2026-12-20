import { defineEventHandler } from 'h3'
import { requireRole } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { classificationVocabulary, listClassificationRules } from '../../../../classification/rules'
import { readClassificationSwitch } from '../../../../classification/switch'
import { MAX_CLASSIFICATION_RULES } from '../../../../../shared/classification/rules'

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'platform-admin')
  const now = new Date()
  return await withRequestRls(event, async (tx) => ({
    now: now.toISOString(),
    switch: await readClassificationSwitch(tx, now),
    rules: await listClassificationRules(tx),
    rule_limit: MAX_CLASSIFICATION_RULES,
    vocabulary: await classificationVocabulary(tx, caller.regionId),
  }))
})
