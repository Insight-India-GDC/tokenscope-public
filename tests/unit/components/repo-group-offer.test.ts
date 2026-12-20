// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import RepoGroupOffer from '../../../app/components/home/RepoGroupOffer.vue'
import CopilotDefaultProjectOffer from '../../../app/components/home/CopilotDefaultProjectOffer.vue'
import type { RepoGroup } from '../../../shared/projects/repo-group'

const FP = 'a'.repeat(64)
const P1 = '9a1e0000-0000-4000-8000-000000000101'
const P2 = '9a1e0000-0000-4000-8000-000000000102'
const PROJECTS = [
  { id: P1, code: 'ATLAS', display_name: 'Atlas', type: 'billable' },
  { id: P2, code: 'BORNEO', display_name: 'Borneo', type: 'billable' },
]
const group = (over: Partial<RepoGroup> = {}): RepoGroup => ({
  repo_fingerprint: FP,
  sessions: 3,
  session_ids: ['s1', 's2', 's3'],
  suggested_project: null,
  ...over,
})
const stubs = { UiButton: { template: '<button v-bind="$attrs"><slot /></button>' } }

let calls: { url: string; opts: { method: string; body: unknown } }[]
beforeEach(() => {
  calls = []
  vi.stubGlobal('$fetch', async (url: string, opts: { method: string; body: unknown }) => {
    calls.push({ url, opts })
    return { bound: true, project_code: 'BORNEO', placed_sessions: 3 }
  })
})
afterEach(() => vi.unstubAllGlobals())

describe('RepoGroupOffer', () => {
  it('shows one line per group, with the count and no repository name', () => {
    const w = mount(RepoGroupOffer, {
      props: { groups: [group()], projects: PROJECTS },
      global: { stubs },
    })
    expect(w.get('[data-testid="repo-group-title"]').text()).toBe(
      '3 sessions from one repo with no project',
    )
  })

  it('lists the group sessions newest first, with tool, device and cost, so two groups of one size are told apart', () => {
    const s = (id: string, first: string, cost: string, device: string | null) => ({
      session_id: id,
      instance_id: null,
      device_name: device,
      session_first: first,
      session_last: first,
      first_event: first,
      last_event: first,
      tokens: 1,
      cost_usd: cost,
      activity: null,
      tool: 'claude-code',
    })
    const sessions = [
      s('s1', '2026-07-20T09:00:00.000Z', '1.50', 'laptop'),
      s('s2', '2026-07-21T09:00:00.000Z', '0.20', null),
      s('s3', '2026-07-19T09:00:00.000Z', '3.00', 'desk'),
      s('s4', '2026-07-18T09:00:00.000Z', '0.10', null),
      s('s5', '2026-07-17T09:00:00.000Z', '0.10', null),
      s('other', '2026-07-22T09:00:00.000Z', '9.00', null),
    ]
    const w = mount(RepoGroupOffer, {
      props: { groups: [group({ sessions: 5, session_ids: ['s1', 's2', 's3', 's4', 's5'] })], projects: PROJECTS, sessions },
      global: { stubs },
    })
    const lines = w.findAll('[data-testid="repo-group-sessions"] li').map((l) => l.text())
    expect(lines).toHaveLength(5)
    expect(lines[0]).toContain('$0.20')
    expect(lines[1]).toMatch(/laptop.*\$1\.50/)
    expect(lines[2]).toMatch(/desk.*\$3\.00/)
    expect(lines[4]).toBe('and 1 more')
    expect(lines.join(' ')).not.toContain('$9.00')
  })

  it('renders nothing without groups', () => {
    const w = mount(RepoGroupOffer, {
      props: { groups: [], projects: PROJECTS },
      global: { stubs },
    })
    expect(w.find('[data-testid="repo-groups"]').exists()).toBe(false)
  })

  it('binds with the chosen project, the fingerprint and the group sessions, then tells the page to refresh', async () => {
    const w = mount(RepoGroupOffer, {
      props: { groups: [group()], projects: PROJECTS },
      global: { stubs },
    })
    const button = w.get('[data-testid="repo-group-bind-aaaaaaaa"]')
    expect(button.attributes('disabled')).toBeDefined()
    await w.get('[data-testid="repo-group-project-aaaaaaaa"]').setValue(P2)
    await button.trigger('click')
    await flushPromises()
    expect(calls).toEqual([
      {
        url: '/api/v1/me/repo-groups/bind',
        opts: {
          method: 'POST',
          body: { repo_fingerprint: FP, project_id: P2, session_ids: ['s1', 's2', 's3'] },
        },
      },
    ])
    expect(w.emitted('changed')).toHaveLength(1)
    expect(w.get('[data-testid="repo-group-done"]').text()).toContain('3 sessions placed on BORNEO')
  })

  it('preselects the suggested project when the person is on it', () => {
    const w = mount(RepoGroupOffer, {
      props: {
        groups: [group({ suggested_project: { id: P1, code: 'ATLAS', name: 'Atlas' } })],
        projects: PROJECTS,
      },
      global: { stubs },
    })
    expect(
      (w.get('[data-testid="repo-group-project-aaaaaaaa"]').element as HTMLSelectElement).value,
    ).toBe(P1)
  })

  it('offers no bind when the repository is bound to a project the person is not on', () => {
    const w = mount(RepoGroupOffer, {
      props: {
        groups: [
          group({
            suggested_project: {
              id: '9a1e0000-0000-4000-8000-000000000199',
              code: 'OTHER',
              name: 'Other',
            },
          }),
        ],
        projects: PROJECTS,
      },
      global: { stubs },
    })
    expect(w.get('[data-testid="repo-group-bound-elsewhere"]').text()).toContain('bound to OTHER')
    expect(w.find('[data-testid="repo-group-bind-aaaaaaaa"]').exists()).toBe(false)
  })

  it('shows the server refusal and does not report success', async () => {
    vi.stubGlobal('$fetch', async () => {
      throw { data: { data: { detail: 'Repository already bound' } } }
    })
    const w = mount(RepoGroupOffer, {
      props: { groups: [group()], projects: PROJECTS },
      global: { stubs },
    })
    await w.get('[data-testid="repo-group-project-aaaaaaaa"]').setValue(P1)
    await w.get('[data-testid="repo-group-bind-aaaaaaaa"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-testid="repo-group-error"]').text()).toBe('Repository already bound')
    expect(w.emitted('changed')).toBeUndefined()
  })
})

describe('CopilotDefaultProjectOffer', () => {
  const props = { projects: PROJECTS, current: { project: null, set_at: null }, copilotDays: 2 }

  it('offers the setting only while Copilot days wait and no default is set', () => {
    expect(
      mount(CopilotDefaultProjectOffer, { props, global: { stubs } })
        .find('[data-testid="copilot-default-offer"]')
        .exists(),
    ).toBe(true)
    expect(
      mount(CopilotDefaultProjectOffer, { props: { ...props, copilotDays: 0 }, global: { stubs } })
        .find('[data-testid="copilot-default-offer"]')
        .exists(),
    ).toBe(false)
    expect(
      mount(CopilotDefaultProjectOffer, { props: { ...props, current: null }, global: { stubs } })
        .find('[data-testid="copilot-default-offer"]')
        .exists(),
    ).toBe(false)
    const set = {
      project: { id: P1, code: 'ATLAS', name: 'Atlas' },
      set_at: '2026-12-12T00:00:00.000000Z',
    }
    expect(
      mount(CopilotDefaultProjectOffer, { props: { ...props, current: set }, global: { stubs } })
        .find('[data-testid="copilot-default-offer"]')
        .exists(),
    ).toBe(false)
  })

  it('saves the chosen project for the person and asks the page to refresh', async () => {
    const w = mount(CopilotDefaultProjectOffer, { props, global: { stubs } })
    expect(w.get('[data-testid="copilot-default-save"]').text()).toBe(
      'Use Atlas for my Copilot days with no repo',
    )
    const select = w.get<HTMLSelectElement>('[data-testid="copilot-default-project-select"]')
    expect(select.element.value).toBe(PROJECTS[0]!.id)
    await select.setValue(P2)
    expect(w.get('[data-testid="copilot-default-save"]').text()).not.toBe('Use Atlas for my Copilot days with no repo')
    await w.get('[data-testid="copilot-default-save"]').trigger('click')
    await flushPromises()
    expect(calls).toEqual([
      {
        url: '/api/v1/me/copilot-default-project',
        opts: { method: 'PUT', body: { project_id: P2 } },
      },
    ])
    expect(w.emitted('changed')).toHaveLength(1)
  })
})
