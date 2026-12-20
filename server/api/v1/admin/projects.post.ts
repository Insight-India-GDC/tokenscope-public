import { defineEventHandler, getHeader } from 'h3'
import { readValidated } from '../../../utils/validated-body'
import { requireRole, requireRegionScope } from '../../../auth/rbac'
import { assertSameOrigin } from '../../../auth/csrf'
import { withRequestRls } from '../../../db/request-rls'
import { createProject, CreateProjectBodySchema as Body } from '../../../projects/create-project'
import { clientAddress } from '../../../utils/client-address'

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  assertSameOrigin(event)
  const body = await readValidated(event, Body)
  await requireRegionScope(event, body.region_id)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    const result = await createProject(
      tx,
      { kind: 'teammate', teammateId: caller.teammateId },
      body,
      { source: 'admin', ipAddress: ip, userAgent: ua },
    )
    return {
      id: result.project.id,
      code: result.project.code,
      is_onboarded: result.project.isOnboarded,
      ...(result.allocation ? { allocation_id: result.allocation.id } : {}),
    }
  })
})
