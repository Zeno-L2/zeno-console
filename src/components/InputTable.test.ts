import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { h } from 'vue'
import { TooltipProvider } from 'nom-ui-vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import type { InputItem } from 'zeno-client'
import { CONTRACT_ID, iface, selectorHex } from '@/core/composables/call-test-helpers'
import InputTable from './InputTable.vue'

const item = (index: number, input: Record<string, unknown> | null): InputItem => ({
  globalInputIndex: BigInt(index),
  batchId: 1n,
  verified: true,
  sendHash: 'ab'.repeat(32),
  sender: 'z1qxemdeddedxplasmaxxxxxxxxxxxxxxxxsctrp',
  inputKind: 0,
  receipt: { status: 'SUCCESS', contractId: CONTRACT_ID, gasUsed: 1n, abortCode: 0 },
  input: input && { inputKind: 0, sourceAccountBlockHash: '', kind: 'CallL2', ...input },
})

function kinds(items: InputItem[], known?: typeof iface) {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:p(.*)*', component: { render: () => null } }] })
  const w = mount(
    { render: () => h(TooltipProvider, null, () => h(InputTable, { items, domainId: 1, domainStatus: null, iface: known })) },
    { global: { plugins: [router] } }
  )
  return w.findAll('tbody tr').map((r) => r.findAll('td')[3].text())
}

describe('InputTable', () => {
  const add = { payload: selectorHex('add') + '0000000000000005' }

  it("names the method of a call with the contract's interface", () => {
    const items = [
      item(3, add),
      item(2, { payload: selectorHex('add').toUpperCase() }),
      item(1, { payload: selectorHex('other') }),
      item(0, { ...add, kind: 'ChunkedInputFinalize' }),
    ]
    expect(kinds(items, iface)).toEqual(['CallL2 add', 'CallL2 add', 'CallL2', 'ChunkedInputFinalize'])
  })

  it('shows the kind alone without an interface or a decoded input', () => {
    expect(kinds([item(1, add), item(0, null)])).toEqual(['CallL2', 'Kind 0'])
    expect(kinds([item(0, null)], iface)).toEqual(['Kind 0'])
  })
})
