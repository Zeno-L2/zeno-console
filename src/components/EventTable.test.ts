import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { h } from 'vue'
import { TooltipProvider } from 'nom-ui-vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import type { ContractInterface } from 'zeno-client'
import type { EventRow } from '@/core'
import { CONTRACT_ID, iface } from '@/core/composables/call-test-helpers'
import EventTable from './EventTable.vue'

const renamed: ContractInterface = {
  ...iface,
  events: [{ ...iface.events[0], fields: [{ name: 'height', type: 'u64', indexed: false }] }],
}
const event = (inputIndex: bigint, iface?: ContractInterface | null): EventRow => ({
  batchId: 1n,
  verified: true,
  contractId: CONTRACT_ID,
  inputIndex,
  eventIndex: 0,
  topics: [renamed.events[0].topic],
  data: '0000000000000005',
  iface,
})

function rows(items: EventRow[]) {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:p(.*)*', component: { render: () => null } }] })
  const props = { items, domainId: 1, domainStatus: null }
  const w = mount({ render: () => h(TooltipProvider, null, () => h(EventTable, props)) }, { global: { plugins: [router] } })
  return w.findAll('tbody tr').map((r) => r.findAll('td')[2].text())
}

describe('EventTable', () => {
  it('decodes each row with the interface of the code that emitted it', () => {
    const [newer, older] = rows([event(3n, iface), event(2n, renamed)])
    expect(newer).toMatch(/Added.*amount.*5/)
    expect(older).toMatch(/Added.*height.*5/)
  })

  it('leaves a row raw without one, and says whether none is known, the code cannot be told or it is looked up', () => {
    const [unknown, untold, reading] = rows([event(3n, null), event(2n), { ...event(1n), isReading: true }])
    expect(unknown).toContain('No interface is known for the code that emitted it')
    expect(untold).toContain('The console could not tell which code emitted it')
    expect(reading).toContain('The console is looking up which code emitted it')
    for (const text of [unknown, untold, reading]) expect(text).not.toContain('amount')
  })
})
