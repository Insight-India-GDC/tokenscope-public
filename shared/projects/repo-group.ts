import { z } from 'zod'
import { WORKLIST_BULK_MAX_ITEMS, type WorklistRepoGroup } from '../schemas/worklist'

export const REPO_FINGERPRINT_RE = /^[0-9a-f]{64}$/

// why(invariant): the shape of one Home group is the worklist's `repo_groups` entry; the group is told apart by its fingerprint, never by a repository name, which the server does not hold for an unbound repository.
export interface RepoGroupProject {
  id: string
  code: string
  name: string
}

export type RepoGroup = WorklistRepoGroup

export const RepoGroupBindBody = z.object({
  repo_fingerprint: z
    .string()
    .regex(REPO_FINGERPRINT_RE, 'a repository fingerprint is 64 hexadecimal characters'),
  project_id: z.string().uuid(),
  session_ids: z.array(z.string().min(1).max(256)).min(1).max(WORKLIST_BULK_MAX_ITEMS),
})
export type RepoGroupBindBody = z.infer<typeof RepoGroupBindBody>

export interface RepoGroupBindResult {
  bound: boolean
  project_code: string
  placed_sessions: number
}

export const CopilotDefaultProjectBody = z.object({ project_id: z.string().uuid().nullable() })
export type CopilotDefaultProjectBody = z.infer<typeof CopilotDefaultProjectBody>

export interface CopilotDefaultProject {
  project: RepoGroupProject | null
  set_at: string | null
  available?: boolean
  turns_on?: string | null
}
