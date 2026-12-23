import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { h, reactive } from 'vue'
import { TooltipProvider } from 'nom-ui-vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { ADDRESS, CONTRACT_ID, connectWallet, disconnectWallet, simulation, useSimulateGateway } from '@/core/composables/call-test-helpers'
import ManageTab from './ManageTab.vue'

const features = { upgrade: true, ownershipTransfer: true, storageQuota: true, payableCalls: true, deposits: true, nativeAddresses: false }
const view = {
  codeHash: '22'.repeat(32), sourceCodeHash: '33'.repeat(32), upgradePolicy: 'IMMUTABLE', owner: ADDRESS,
  ownerCaller: '44'.repeat(32), quota: { purchased: 0n, used: 0n }, nativeAddress: null,
}

async function render() {
  const props = reactive({ contractId: CONTRACT_ID })
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:p(.*)*', component: { render: () => null } }] })
  const w = mount({ render: () => h(TooltipProvider, null, () => h(ManageTab, { domainId: 1, contractId: props.contractId, view, check: null, features } as never)) }, { global: { plugins: [router] } })
  await flushPromises()
  const press = async (label: string) => {
    await w.findAll('button').find((b) => b.text() === label)!.trigger('click')
    // The amount is read, the gateway asked and the wallet called, each behind promises of its own.
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve))
    await flushPromises()
  }
  return { w, props, press, heldBack: () => w.find('[data-slot="deposit-held-back"]') }
}

describe('a deposit from the Manage tab', () => {
  afterEach(async () => {
    await disconnectWallet()
    vi.restoreAllMocks()
  })

  it('is held back while the gateway expects it to fail, and goes with a second press', async () => {
    const stub = await connectWallet()
    const sends = () => stub.calls.filter((c) => c.method === 'sendAccountBlock').length
    const rig = useSimulateGateway()
    rig.answers.pending = simulation({ status: 'STORAGE_QUOTA_EXCEEDED' })
    const { w, props, press, heldBack } = await render()
    await w.find('#m-amount').setValue('1')
    await press('Deposit')
    expect(heldBack().text()).toContain('STORAGE_QUOTA_EXCEEDED: The contract had no storage left')
    expect(heldBack().text()).toContain('Nothing was sent.')
    expect(sends()).toBe(0)
    expect(w.find('[role="alert"].text-destructive').exists()).toBe(false)

    // The answer was for one amount and one contract.
    await w.find('#m-amount').setValue('2')
    expect(heldBack().exists()).toBe(false)
    await press('Deposit')
    expect(heldBack().exists()).toBe(true)
    props.contractId = 'ef'.repeat(32)
    await flushPromises()
    expect(heldBack().exists()).toBe(false)

    await press('Deposit')
    await press('Deposit anyway')
    expect(sends()).toBe(1)
    expect(heldBack().exists()).toBe(false)
  })

  it('goes at once when the gateway expects success', async () => {
    const stub = await connectWallet()
    useSimulateGateway().answers.pending = simulation()
    const { w, press, heldBack } = await render()
    await w.find('#m-amount').setValue('1')
    await press('Deposit')
    expect(heldBack().exists()).toBe(false)
    expect(stub.calls.filter((c) => c.method === 'sendAccountBlock')).toHaveLength(1)
  })
})
