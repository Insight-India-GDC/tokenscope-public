import { createOpenAiWorkspaceClient, OpenAiWorkspaceApiError } from './client'

export type OpenAiScopeCheck = 'verified' | 'pending' | 'denied' | 'unavailable' | 'misconfigured'

const DAY_MS = 86_400_000

export function openAiDayWindow(day: string) {
  const start = new Date(`${day}T00:00:00.000Z`)
  return { start, end: new Date(start.getTime() + DAY_MS) }
}

async function checkScope(probe: () => Promise<unknown>): Promise<OpenAiScopeCheck> {
  try {
    await probe()
    return 'verified'
  } catch (error) {
    if (!(error instanceof OpenAiWorkspaceApiError)) return 'unavailable'
    if (error.status === 401 || error.status === 403) return 'denied'
    if (error.status === 400 || error.status === 404 || error.status === 502) return 'misconfigured'
    return 'unavailable'
  }
}

export async function verifyOpenAiWorkspace(
  workspaceId: string,
  adminKey: string | null,
  now = new Date(),
): Promise<{ usage: OpenAiScopeCheck; members: OpenAiScopeCheck }> {
  if (!adminKey) return { usage: 'pending', members: 'pending' }
  const client = createOpenAiWorkspaceClient({ workspaceId, adminKey })
  const today = new Date(now.toISOString().slice(0, 10) + 'T00:00:00.000Z')
  const yesterday = new Date(today.getTime() - DAY_MS)
  const [usage, members] = await Promise.all([
    checkScope(() => client.sampleUsage(yesterday, today)),
    checkScope(() => client.sampleMembers()),
  ])
  return { usage, members }
}
