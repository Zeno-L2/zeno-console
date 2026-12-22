import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { h } from 'vue'
import { TooltipProvider } from 'nom-ui-vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import type { InputItem } from 'zeno-client'
import { CONTRACT_ID, iface, selectorHex } from '@/core/composables/call-test-helpers'
import InputTable from './InputTable.vue'

const item = (index: number, input: Record<string, unknown> | null, contractId = CONTRACT_ID): InputItem => ({
  globalInputIndex: BigInt(index),
  batchId: 1n,
  verified: true,
  sendHash: 'ab'.repeat(32),
  sender: 'z1qxemdeddedxplasmaxxxxxxxxxxxxxxxxsctrp',
  inputKind: 0,
  receipt: { status: 'SUCCESS', contractId, gasUsed: 1n, abortCode: 0 },
  input: input && { inputKind: 0, sourceAccountBlockHash: '', kind: 'CallL2', ...input },
})

function kinds(items: InputItem[], interfaces?: Record<string, typeof iface>) {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:p(.*)*', component: { render: () => null } }] })
  const w = mount(
    { render: () => h(TooltipProvider, null, () => h(InputTable, { items, domainId: 1, domainStatus: null, interfaces })) },
    { global: { plugins: [router] } }
  )
  return w.findAll('tbody tr').map((r) => r.findAll('td')[3].text())
}

describe('InputTable', () => {
  const add = { payload: selectorHex('add') + '0000000000000005' }

  it("names the method of a call with its contract's interface", () => {
    const items = [
      item(4, add),
      item(3, { payload: selectorHex('add').toUpperCase() }),
      item(2, { payload: selectorHex('other') }),
      item(1, add, '22'.repeat(32)),
      item(0, { ...add, kind: 'ChunkedInputFinalize' }),
    ]
    expect(kinds(items, { [CONTRACT_ID]: iface })).toEqual(['CallL2 add', 'CallL2 add', 'CallL2', 'CallL2', 'ChunkedInputFinalize'])
  })

  it('shows the kind alone without an interface or a decoded input', () => {
    expect(kinds([item(1, add), item(0, null)])).toEqual(['CallL2', 'Kind 0'])
    expect(kinds([item(0, null)], { [CONTRACT_ID]: iface })).toEqual(['Kind 0'])
  })
})
