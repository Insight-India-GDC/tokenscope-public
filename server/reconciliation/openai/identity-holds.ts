import { and, eq, inArray } from 'drizzle-orm'
import { openaiWorkspaceDailyUsage, openaiWorkspaceUser } from '../../../drizzle/schema'
import type { WorkspaceTransaction } from './workspace-slice'

type DailyFact = typeof openaiWorkspaceDailyUsage.$inferInsert

export async function listConflictedOpenaiUsers(tx: WorkspaceTransaction, connectionId: string) {
  const users = await tx
    .select({ providerUserId: openaiWorkspaceUser.providerUserId })
    .from(openaiWorkspaceUser)
    .where(
      and(
        eq(openaiWorkspaceUser.connectionId, connectionId),
        eq(openaiWorkspaceUser.identityConflict, true),
      ),
    )
  return new Set(users.map(({ providerUserId }) => providerUserId))
}

function factKey(row: DailyFact) {
  return JSON.stringify([row.usageDay, row.providerUserId, row.clientId])
}

export async function preserveOpenaiIdentityHolds(
  tx: WorkspaceTransaction,
  connectionId: string,
  days: string[],
  incoming: DailyFact[],
  conflicts: ReadonlySet<string>,
): Promise<DailyFact[]> {
  if (conflicts.size === 0) return incoming
  const history = await tx
    .select({ usage: openaiWorkspaceDailyUsage })
    .from(openaiWorkspaceDailyUsage)
    .innerJoin(
      openaiWorkspaceUser,
      and(
        eq(openaiWorkspaceDailyUsage.connectionId, openaiWorkspaceUser.connectionId),
        eq(openaiWorkspaceDailyUsage.providerUserId, openaiWorkspaceUser.providerUserId),
      ),
    )
    .where(
      and(
        eq(openaiWorkspaceDailyUsage.connectionId, connectionId),
        inArray(openaiWorkspaceDailyUsage.usageDay, days),
        eq(openaiWorkspaceUser.identityConflict, true),
        eq(openaiWorkspaceDailyUsage.identityHeld, false),
      ),
    )
  const retained = new Map(history.map(({ usage }) => [factKey(usage), usage]))
  const selected = incoming
    .filter((row) => !retained.has(factKey(row)))
    .map((row) => ({ ...row, identityHeld: conflicts.has(row.providerUserId) }))
  return [...retained.values(), ...selected]
}
