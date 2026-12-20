// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { mount } from '@vue/test-utils'
import CheckpointCard from '../../../app/components/finops/CheckpointCard.vue'
import CampaignChart from '../../../app/components/finops/CampaignChart.vue'
import CampaignFacts from '../../../app/components/finops/CampaignFacts.vue'
import MyCampaigns from '../../../app/components/usage/MyCampaigns.vue'
import type { MyCampaignCard } from '../../../shared/finops/campaigns'
import { EARLY_NOTE } from '../../../app/utils/finops-campaign'
import { CAMPAIGN_ID, detailBody } from '../finops/campaign-ui-fixture'

const STUBS = {
  UiCard: { template: '<div data-stub="card" v-bind="$attrs"><slot /></div>' },
  UiEyebrow: { template: '<p><slot /></p>' },
  UiAuxFetchError: { props: ['error', 'label'], template: '<p v-if="error" data-testid="aux-error">Couldn\'t load {{ label }}</p>' },
}

const cardOf = (i: number) => {
  const body = detailBody()
  return mount(CheckpointCard, {
    props: { checkpoint: body.result.checkpoints[i]!, measure: 'frontier-share', audience: 'Cloud Platforms', reference: 'The rest of the organisation' },
  })
}

describe('CheckpointCard', () => {
  it('shows a reached day 30 with both groups, the dollars, the people and the early warning', () => {
    const w = cardOf(0)
    expect(w.text()).toContain('reached 10 Dec')
    expect(w.get('[data-testid="campaign-checkpoint-audience"]').text()).toBe('Cloud Platforms 81% to 58%')
    expect(w.text()).toContain('The rest of the organisation 79% to 76%')
    expect(w.get('[data-testid="campaign-checkpoint-avoided"]').text()).toBe('about $4,100 a month avoided')
    expect(w.get('[data-testid="campaign-checkpoint-people"]').text()).toBe('112 of 140 who had the finding changed (184 in the audience)')
    expect(w.get('[data-testid="campaign-checkpoint-early"]').text()).toBe(EARLY_NOTE)
  })

  it('shows a checkpoint ahead as dated and not yet measured, without figures', () => {
    const w = cardOf(1)
    expect(w.text()).toContain('Day 60')
    expect(w.text()).toContain('9 Jan')
    expect(w.text()).toContain('Ahead')
    expect(w.text()).toContain('Measured the same way once the day is settled.')
    expect(w.find('[data-testid="campaign-checkpoint-avoided"]').exists()).toBe(false)
    expect(w.find('[data-testid="campaign-checkpoint-early"]').exists()).toBe(false)
  })

  it('marks day 30 as early even before it is reached', () => {
    const body = detailBody()
    const cp = { ...body.result.checkpoints[0]!, reached: false, primary: null }
    const w = mount(CheckpointCard, { props: { checkpoint: cp, measure: 'frontier-share', audience: 'A', reference: null } })
    expect(w.find('[data-testid="campaign-checkpoint-early"]').exists()).toBe(true)
  })

  it('says how many people are still being worked out instead of a count', () => {
    const body = detailBody()
    const cp = { ...body.result.checkpoints[0]!, peopleChanged: { available: false as const, pending: 7 } }
    const w = mount(CheckpointCard, { props: { checkpoint: cp, measure: 'frontier-share', audience: 'A', reference: null } })
    expect(w.get('[data-testid="campaign-checkpoint-people"]').text()).toBe('People changed being worked out (7 pending)')
  })
})

describe('CampaignChart', () => {
  const mountChart = (mutate?: (b: ReturnType<typeof detailBody>) => void) => {
    const body = detailBody()
    mutate?.(body)
    return mount(CampaignChart, { props: { result: body.result, annotations: body.annotations, clock: body.clock }, global: { stubs: STUBS } })
  }

  it('describes the chart for a screen reader, with both groups and the notes', () => {
    const label = mountChart().get('[data-testid="campaign-chart-svg"]').attributes('aria-label') ?? ''
    expect(label).toContain('Frontier model share of spend, daily on settled days')
    expect(label).toContain('Cloud Platforms: 81% in the baseline, 60% on 13 Dec 2026.')
    expect(label).toContain('The rest of the organisation, for reference: 79% in the baseline, 78% on 13 Dec 2026.')
    expect(label).toContain('Claude Opus price change on 1 Dec 2026')
    expect(mountChart().get('[data-testid="campaign-chart-svg"]').attributes('role')).toBe('img')
  })

  it('draws checkpoints ahead dashed and the reached one solid', () => {
    const lines = mountChart().findAll('line[stroke-dasharray="6 5"]')
    expect(lines).toHaveLength(2)
  })

  it('labels the last settled day as today', () => {
    expect(mountChart().get('[data-testid="campaign-chart-last-day"]').text()).toBe('Today, day 33')
  })

  it('draws no reference line when there is no reference', () => {
    const w = mountChart((b) => {
      b.result.reference = null
    })
    expect(w.find('[data-testid="campaign-chart-rest"]').exists()).toBe(false)
    expect(w.text()).not.toContain('for reference')
  })

  it('never draws a day after the last settled day', () => {
    const w = mountChart((b) => {
      b.result.series.primary.points.push({ day: '2026-12-14', audience: 0.1, rest: 0.1 })
    })
    expect(w.get('[data-testid="campaign-chart-last-day"]').text()).toBe('Today, day 33')
  })

  it('offers every settled day as a table, with what is drawn on each day', async () => {
    const w = mountChart()
    await w.get('[data-testid="chart-view-table"]').trigger('click')
    const table = w.get('[data-testid="campaign-chart-table"]')
    expect(table.findAll('tbody tr')).toHaveLength(90)
    expect(table.text()).toContain('Campaign starts')
    expect(table.text()).toContain('Claude Opus price change')
  })

  it('switches to the second measure', async () => {
    const w = mountChart()
    await w.get('[data-testid="campaign-measure-cost-per-active-day"]').trigger('click')
    expect(w.text()).toContain('Cloud Platforms $10.60')
  })
})

describe('CampaignFacts', () => {
  const mountFacts = (withResult: boolean) => {
    const body = detailBody()
    return mount(CampaignFacts, {
      props: { campaign: body.campaign, result: withResult ? body.result : null, clock: body.clock },
      global: { stubs: STUBS },
    })
  }

  it('gives the audience, its size and the reference from the result', () => {
    const w = mountFacts(true)
    expect(w.get('[data-testid="campaign-fact-audience"]').text()).toContain('Cloud Platforms 184 people')
    expect(w.get('[data-testid="campaign-fact-started"]').text()).toContain('day 33 of 90')
  })

  it('shows no count and no reference, never zeros, when the result is not known', () => {
    const w = mountFacts(false)
    expect(w.get('[data-testid="campaign-fact-audience"]').text()).toBe('Business Unit')
    expect(w.get('[data-testid="campaign-reference-unknown"]').text()).toBe('Not known')
    expect(w.get('[data-testid="campaign-fact-started"]').text()).toContain('day 33 of 90')
    expect(w.text()).not.toMatch(/\b0 people/)
  })
})

describe('MyCampaigns', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const card = (over: Partial<MyCampaignCard> = {}): MyCampaignCard => ({
    id: CAMPAIGN_ID,
    name: 'Sonnet by default for routine work',
    ask: 'Use Sonnet for routine work and keep Opus for hard problems.',
    leverName: 'Model routing',
    measure: 'frontier-share',
    target: { value: 0.6, byDay: 90 },
    startDay: '2026-11-10',
    decisionDay: '2027-02-08',
    dayIndex: 33,
    audienceLabel: 'Your Business Unit',
    group: { baseline: 0.81, latest: 0.58, latestDay: '2026-12-13' },
    groupWithheld: null,
    nextCheckpoint: { day: 60, date: '2027-01-09' },
    ...over,
  })
  const mountMine = (campaigns: MyCampaignCard[], error: unknown = null) => {
    vi.stubGlobal('useFetch', () => ({
      data: ref({ clock: { today: '2026-12-14', settledThrough: '2026-12-13' }, campaigns }),
      error: ref(error),
      refresh: vi.fn(),
    }))
    return mount(MyCampaigns, { global: { stubs: STUBS } })
  }

  it('shows what the campaign asks, the group figures and the next checkpoint', () => {
    const w = mountMine([card()])
    expect(w.text()).toContain('Use Sonnet for routine work and keep Opus for hard problems.')
    expect(w.text()).toContain('aiming for under 60% by day 90')
    expect(w.get(`[data-testid="my-campaign-group-${CAMPAIGN_ID}"]`).text()).toBe('The group: 81% before the start, 58% on 13 Dec 2026.')
    expect(w.text()).toContain('Next checkpoint: day 60, 9 Jan 2027.')
  })

  it('gives the reason instead of group figures when there are none to show', () => {
    const small = mountMine([card({ group: null, groupWithheld: 'under-five' })])
    expect(small.get(`[data-testid="my-campaign-no-group-${CAMPAIGN_ID}"]`).text()).toBe('Group figures are shown for five people or more.')
    const early = mountMine([card({ group: null, groupWithheld: 'no-result' })])
    expect(early.get(`[data-testid="my-campaign-no-group-${CAMPAIGN_ID}"]`).text()).toBe("Figures appear after the first night's result.")
  })

  it('shows nothing when the person is in no campaign', () => {
    expect(mountMine([]).find('[data-testid="my-campaigns"]').exists()).toBe(false)
  })

  it('says it could not load, rather than showing nothing, when the read fails', () => {
    expect(mountMine([], new Error('down')).find('[data-testid="aux-error"]').exists()).toBe(true)
  })
})
