import { defineEventHandler } from 'h3'
import { readValidated } from '../../../../utils/validated-body'
import { requireRole } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { requestClock } from '../../../../utils/request-clock'
import { RateCardBody, assertNoDuplicateLines } from '../../../../admin/rate-card-draft'
import { readRateCardPreview } from '../../../../admin/rate-card-preview'
import { resolveRateCardTarget } from '../../../../admin/rate-card-target'
import { previewMonth } from '../../../../../shared/admin/rate-card-preview'

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  assertSameOrigin(event)
  const body = await readValidated(event, RateCardBody)
  assertNoDuplicateLines(body.lines)
  const { regionId, couId } = await resolveRateCardTarget(event, caller.role, body)

  const clock = requestClock(event)
  const month = previewMonth(clock.settledThrough)
  const draft = {
    regionId,
    couId,
    lines: body.lines.map((l) => ({
      unit: l.unit,
      unitQty: l.unit_qty,
      unitCostUsd: Number(l.unit_cost_usd),
      model: l.model,
    })),
  }

  const result = await withRequestRls(event, (tx) =>
    readRateCardPreview(tx, { scopeKey: body.scope_key, regionId, couId, month, draft }),
  )

  return {
    estimate: true,
    today: clock.today,
    settled_through: clock.settledThrough,
    month: result.month,
    has_usage: result.hasUsage,
    now_usd: result.nowUsd,
    new_usd: result.newUsd,
    change_usd: result.changeUsd,
    change_pct: result.changePct,
    lines: result.lines.map((l) => ({
      label: l.label,
      model: l.model,
      token_type: l.tokenType,
      now_usd: l.nowUsd,
      new_usd: l.newUsd,
      change_usd: l.changeUsd,
    })),
    other: result.other
      ? { count: result.other.count, now_usd: result.other.nowUsd, new_usd: result.other.newUsd, change_usd: result.other.changeUsd }
      : null,
    unpriced_now: result.unpricedNow,
    unpriced_new: result.unpricedNew,
    not_priced: result.notPriced,
  }
})
