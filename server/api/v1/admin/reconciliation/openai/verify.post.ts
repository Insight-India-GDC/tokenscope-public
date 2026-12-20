import { createError, defineEventHandler, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole } from '../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { recordAuditEvent } from '../../../../../db/audit'
import { withRequestRls } from '../../../../../db/request-rls'
import { readOpenaiAdminKey } from '../../../../../reconciliation/credentials'
import { verifyOpenAiWorkspace } from '../../../../../reconciliation/openai/verification'
import { clientAddress } from '../../../../../utils/client-address'
import { readValidated } from '../../../../../utils/validated-body'

const Body = z.object({ enterpriseId: z.uuid() })

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const { enterpriseId } = await readValidated(event, Body)
  const [workspace] = await withRequestRls(event, (db) =>
    db.execute<{ external_id: string; credential_secret_name: string | null }>(sql`
      SELECT external_id, credential_secret_name FROM provider_enterprise
      WHERE id = ${enterpriseId}::uuid AND provider = 'openai'
    `),
  )
  if (!workspace) {
    throw createError({
      statusCode: 404,
      statusMessage: 'OpenAI workspace not found',
      data: {
        type: 'https://tokenscope.example.com/errors/not-found',
        title: 'OpenAI workspace not found',
        status: 404,
        detail: 'The selected provider connection is not an OpenAI workspace.',
      },
    })
  }
  const checks = await verifyOpenAiWorkspace(
    workspace.external_id,
    readOpenaiAdminKey(workspace.credential_secret_name),
  )
  await withRequestRls(event, (db) =>
    recordAuditEvent(db, {
      eventType: 'openai-workspace-verified',
      actorTeammateId: caller.teammateId,
      subjectKind: 'provider-enterprise',
      subjectId: enterpriseId,
      payload: checks,
      ipAddress: clientAddress(event) ?? null,
      userAgent: getHeader(event, 'user-agent') ?? null,
    }),
  )
  return checks
})
