import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { h } from 'vue'
import { TooltipProvider } from 'nom-ui-vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import type { ContractInterface, EventItem } from 'zeno-client'
import { inputKey } from '@/core'
import { CONTRACT_ID, iface } from '@/core/composables/call-test-helpers'
import EventTable from './EventTable.vue'

const renamed: ContractInterface = {
  ...iface,
  events: [{ ...iface.events[0], fields: [{ name: 'height', type: 'u64', indexed: false }] }],
}
const event = (inputIndex: bigint): EventItem => ({
  batchId: 1n,
  verified: true,
  contractId: CONTRACT_ID,
  inputIndex,
  eventIndex: 0,
  topics: [iface.events[0].topic],
  data: '0000000000000005',
})

function rows(items: EventItem[], byInput?: ReadonlyMap<string, ContractInterface | null>) {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:p(.*)*', component: { render: () => null } }] })
  const props = { items, domainId: 1, domainStatus: null, interfaces: { [CONTRACT_ID]: iface }, byInput }
  const w = mount({ render: () => h(TooltipProvider, null, () => h(EventTable, props)) }, { global: { plugins: [router] } })
  return w.findAll('tbody tr').map((r) => r.findAll('td')[2].text())
}

describe('EventTable', () => {
  it('decodes a row with the interface of its contract', () => {
    expect(rows([event(1n)])[0]).toMatch(/Added.*amount.*5/)
  })

  it('decodes a row with the interface of the code that emitted it, where that is known', () => {
    const [newer, older, unknown] = rows([event(3n), event(2n), event(1n)], new Map([[inputKey(CONTRACT_ID.toUpperCase(), 2n), renamed], [inputKey(CONTRACT_ID, 1n), null]]))
    expect(newer).toMatch(/Added.*amount.*5/)
    expect(older).toMatch(/Added.*height.*5/)
    expect(unknown).toContain('No interface is known for the code that emitted it')
    expect(unknown).not.toContain('amount')
  })
})
