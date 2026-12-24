import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { settlement } from 'znn-typescript-sdk'
import DomainCard from './DomainCard.vue'

const card = (status: number) =>
  mount(DomainCard, {
    props: {
      domain: {
        domainId: 3,
        domainClass: 0,
        runtimeKind: 1,
        finalityModel: 0,
        status,
        withdrawalDelay: 10,
        runtimeUpgradeDelay: 20,
        approvedDAModes: [0],
        receivedInputCount: 4,
      } as never,
    },
  })

describe('DomainCard', () => {
  it('shows no min executors or escape hatch', () => {
    const text = card(settlement.DomainStatus.ACTIVE).text()
    expect(text).not.toContain('Min executors')
    expect(text).not.toContain('Escape hatch')
  })

  it('says how long both delays take', () => {
    const text = card(settlement.DomainStatus.ACTIVE).text()
    expect(text).toContain('Withdrawal delay10 momentums, about 2 min')
    expect(text).toContain('Runtime upgrade delay20 momentums, about 4 min')
  })

  it('notes what a paused domain still admits', () => {
    const paused = card(settlement.DomainStatus.PAUSED)
    expect(paused.find('[data-slot="paused-calls"]').text()).toContain('CallL2 calls that carry no value')
    expect(card(settlement.DomainStatus.ACTIVE).find('[data-slot="paused-calls"]').exists()).toBe(false)
  })
})
