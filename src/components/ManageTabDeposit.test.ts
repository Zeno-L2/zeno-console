import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { h, reactive } from 'vue'
import { TooltipProvider } from 'nom-ui-vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { AccountService, GatewayService, SettlementService } from '@/core'
import { ADDRESS, CONTRACT_ID, connectWallet, disconnectWallet, simulation, useSimulateGateway } from '@/core/composables/call-test-helpers'
import ManageTab from './ManageTab.vue'

const OTHER = 'z1qzal6c5s9rjnnxd2z7dvdhjxpmmj4fmw56a0mz'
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
  return {
    w,
    props,
    press,
    heldBack: () => w.find('[data-slot="deposit-held-back"]'),
    alert: () => w.findAll('[role="alert"].text-destructive').map((a) => a.text()).join(),
  }
}

/** Keeps every answer of the gateway back until the returned function is called. */
async function holdGateway() {
  const service = GatewayService.getInstance()
  const client = await service.client()
  let answer!: () => void
  const held = new Promise<void>((resolve) => (answer = resolve))
  vi.spyOn(service, 'client').mockImplementation(async () => {
    await held
    return client
  })
  return answer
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

  it('keeps its form as it was pressed until the gateway has answered', async () => {
    const stub = await connectWallet()
    useSimulateGateway().answers.pending = simulation({ status: 'OUT_OF_GAS' })
    const answer = await holdGateway()
    const { w, press, heldBack } = await render()
    const locked = () => w.find('[data-slot="deposit-form"]').attributes('disabled') !== undefined
    await w.find('#m-amount').setValue('1')
    expect(locked()).toBe(false)
    await press('Deposit')
    expect(locked()).toBe(true)
    const status = w.find('[role="status"]')
    expect(status.text()).toBe('Asking the gateway what this deposit would do.')

    answer()
    await vi.waitFor(() => expect(heldBack().exists()).toBe(true))
    expect(locked()).toBe(false)
    expect(status.text()).toBe('')
    // The second click of a double click meets the same button again, not "Deposit anyway".
    const deposit = w.findAll('button').find((b) => b.text() === 'Deposit')!
    expect(deposit.element.compareDocumentPosition(heldBack().element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(stub.calls.some((c) => c.method === 'sendAccountBlock')).toBe(false)
  })

  it('is not judged by the answer for another account or contract', async () => {
    const stub = await connectWallet()
    const rig = useSimulateGateway()
    rig.answers.pending = simulation({ status: 'STORAGE_QUOTA_EXCEEDED' })
    const { w, props, press, heldBack, alert } = await render()
    await w.find('#m-amount').setValue('1')
    await press('Deposit')
    expect(heldBack().exists()).toBe(true)
    stub.emit('accountsChanged', [OTHER])
    await flushPromises()
    expect(heldBack().exists()).toBe(false)

    // The account, then the contract, changes while the gateway is asked. It would let the deposit go.
    rig.answers.pending = simulation()
    for (const change of [() => stub.emit('accountsChanged', [ADDRESS]), () => (props.contractId = 'ef'.repeat(32))]) {
      const answer = await holdGateway()
      await press('Deposit')
      change()
      await flushPromises()
      answer()
      await vi.waitFor(() => expect(alert()).toBe('The account or the contract changed before the wallet was asked, so nothing was sent.'))
    }
    expect(stub.calls.some((c) => c.method === 'sendAccountBlock')).toBe(false)
  })

  describe.each(['Deposit', 'Deposit anyway'])('with "%s"', (label) => {
    const held: [string, () => { mockImplementationOnce: (wait: () => Promise<never>) => unknown }][] = [
      ['the node reads the token', () => vi.spyOn(SettlementService.prototype, 'getAssetInfo') as never],
      ['the node reads the account', () => vi.spyOn(AccountService.prototype, 'getFrontierBlockHeight') as never],
    ]
    const changes = ['the tab is left', 'another contract is opened', 'the account changes']
    const cases = held.flatMap(([what, read]) => changes.map((change) => [change, what, read] as const))

    it.each(cases)('is not sent when %s while %s', async (change, _what, reads) => {
      const stub = await connectWallet()
      const rig = useSimulateGateway()
      rig.answers.pending = simulation({ status: 'STORAGE_QUOTA_EXCEEDED' })
      const { w, props, press, alert } = await render()
      await w.find('#m-amount').setValue('1')
      if (label === 'Deposit anyway') await press('Deposit')
      rig.answers.pending = simulation()
      let answer: (() => void) | null = null
      reads().mockImplementationOnce(() => new Promise((resolve) => (answer = () => resolve({} as never))))
      await press(label)
      await vi.waitFor(() => expect(answer).not.toBeNull())
      if (change === 'the tab is left') w.unmount()
      else if (change === 'the account changes') stub.emit('accountsChanged', [OTHER])
      else props.contractId = 'ef'.repeat(32)
      await flushPromises()
      answer!()
      const text = 'The account or the contract changed before the wallet was asked, so nothing was sent.'
      if (change !== 'the tab is left') await vi.waitFor(() => expect(alert()).toBe(text))
      for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve))
      expect(stub.calls.some((c) => c.method === 'sendAccountBlock')).toBe(false)
    })
  })

  it('is not sent once its tab is left before the gateway has answered', async () => {
    const stub = await connectWallet()
    useSimulateGateway().answers.pending = simulation()
    const answer = await holdGateway()
    const { w, press } = await render()
    await w.find('#m-amount').setValue('1')
    await press('Deposit')
    w.unmount()
    answer()
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve))
    expect(stub.calls.some((c) => c.method === 'sendAccountBlock')).toBe(false)
  })

  it('is asked about again after one that was to go anyway got stuck before the send', async () => {
    const stub = await connectWallet()
    useSimulateGateway().answers.pending = simulation({ status: 'STORAGE_QUOTA_EXCEEDED' })
    const { w, press, heldBack, alert } = await render()
    await w.find('#m-amount').setValue('1')
    await press('Deposit')
    const taken = vi.spyOn(SettlementService.prototype, 'getAssetInfo').mockRejectedValueOnce(new Error('The node does not answer.'))
    await press('Deposit anyway')
    expect(taken).toHaveBeenCalled()
    expect(alert()).toBe('The node does not answer.')
    await press('Deposit')
    expect(heldBack().exists()).toBe(true)
    expect(stub.calls.some((c) => c.method === 'sendAccountBlock')).toBe(false)
  })

  it('does not go anyway while another send is on its way', async () => {
    await connectWallet()
    useSimulateGateway().answers.pending = simulation({ status: 'STORAGE_QUOTA_EXCEEDED' })
    const { w, press, heldBack } = await render()
    await w.find('#m-amount').setValue('1')
    await press('Deposit')
    expect(heldBack().find('button').attributes('disabled')).toBeUndefined()
    vi.spyOn(SettlementService.prototype, 'getPeripheryConfig').mockReturnValue(new Promise(() => undefined))
    await w.find('#m-bytes').setValue('100')
    await press('Buy storage')
    expect(heldBack().find('button').attributes('disabled')).toBeDefined()
    expect(w.find('[data-slot="deposit-form"]').attributes('disabled')).toBeUndefined()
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
