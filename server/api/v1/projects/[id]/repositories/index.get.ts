import { defineEventHandler, createError } from 'h3'
import { requireAuth } from '../../../../../auth/rbac'
import { assertProjectManagerOrAdmin, loadProjectTarget } from '../../../../../auth/project-authority'
import { withRequestRls } from '../../../../../db/request-rls'
import { requireUuidParam } from '../../../../../utils/require-uuid-param'
import { listRepoBindings } from '../../../../../projects/repo-binding'
import type { RepoBindingList } from '../../../../../../shared/projects/repo-binding'

// why(rbac): the repositories bound to a project are read by the same people who may bind them: its managers and the admins of its region.
export default defineEventHandler(async (event): Promise<RepoBindingList> => {
  await requireAuth(event)
  const id = requireUuidParam(event, 'id', 'project id')
  return await withRequestRls(event, async (tx) => {
    const proj = await loadProjectTarget(tx, id)
    if (!proj) throw createError({ statusCode: 404, statusMessage: 'Project not found' })
    await assertProjectManagerOrAdmin(event, tx, proj)
    return { repositories: await listRepoBindings(tx, id) }
  })
})
