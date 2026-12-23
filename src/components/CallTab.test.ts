import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { ReceiptResult } from 'zeno-client'
import { h } from 'vue'
import { TooltipProvider } from 'nom-ui-vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { setTrackerFactory } from '@/core'
import type { TxTrackerService } from '@/core'
import { CONTRACT_ID, connectWallet, disconnectWallet, iface, simulation, useSimulateGateway } from '@/core/composables/call-test-helpers'
import { useSettings } from '@/core/composables/useSettings'
import { result } from '../../test/replay-client'
import CallTab from './CallTab.vue'

const features = { upgrade: true, ownershipTransfer: true, storageQuota: true, payableCalls: true, deposits: true, nativeAddresses: false }

async function render(props: Record<string, unknown> = {}) {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:p(.*)*', component: { render: () => null } }] })
  const wrapper = mount(
    {
      render: () =>
        h(TooltipProvider, null, () => h(CallTab, { domainId: 1, contractId: CONTRACT_ID, iface, features, tag: 'latest', ...props } as never)),
    },
    { global: { plugins: [router] } }
  )
  await flushPromises()
  return wrapper
}

const buttons = (w: ReturnType<typeof mount>) => w.findAll('button').map((b) => b.text())

describe('CallTab', () => {
  beforeEach(() => {
    useSimulateGateway()
  })
  afterEach(async () => {
    await disconnectWallet()
    setTrackerFactory(null)
    vi.restoreAllMocks()
  })

  it('selects the first method and offers Preview and Send for a method that writes', async () => {
    await connectWallet()
    const w = await render()
    expect(buttons(w)).toContain('Preview')
    expect(buttons(w)).toContain('Send')
    expect(w.text()).toContain('amount')
    await w.find('#arg-amount').setValue('5')
    expect(w.text()).toContain('L1 plasma')
  })

  it('simulates in the domain it is given while the settings domain differs', async () => {
    const rig = useSimulateGateway()
    expect(useSettings().settings.value.domainId).toBe(1)
    const w = await render({ domainId: 2, iface: null })
    await w.find('#raw-payload').setValue('00')
    await w.findAll('button').find((b) => b.text() === 'Preview')?.trigger('click')
    await vi.waitFor(() => expect(rig.requests.length).toBeGreaterThan(0))
    expect(rig.requests[0].params[0]).toBe(2)
  })

  it('offers a raw payload field when there is no interface', async () => {
    const w = await render({ iface: null })
    expect(w.text()).toContain('Payload (hex)')
    expect(w.find('#raw-payload').exists()).toBe(true)
  })

  it('shows the preview result with its gas, return value and a gateway badge', async () => {
    await connectWallet()
    const w = await render()
    await w.find('#arg-amount').setValue('5')
    await w.findAll('button').find((b) => b.text() === 'Preview')?.trigger('click')
    await vi.waitFor(() => expect(w.find('[data-slot="simulation"]').exists()).toBe(true))
    const sim = w.find('[data-slot="simulation"]')
    expect(sim.text()).toContain('SUCCESS')
    expect(sim.text()).toContain('4000')
    expect(sim.text()).toContain('9')
    expect(sim.find('[data-slot="verification-badge"]').attributes('data-state')).toBe('gateway')
  })

  it('shows a simulated revert by name before anything is sent', async () => {
    const rig = useSimulateGateway()
    rig.answers.latest = simulation({ status: 'REVERT', abortCode: 1, returnData: '000000000000002a' })
    await connectWallet()
    const w = await render()
    await w.find('#arg-amount').setValue('5')
    await w.findAll('button').find((b) => b.text() === 'Preview')?.trigger('click')
    await vi.waitFor(() => expect(w.find('[data-slot="simulation"]').exists()).toBe(true))
    const sim = w.find('[data-slot="simulation"]')
    expect(sim.text()).toContain('Overflow')
    expect(sim.text()).toContain('limit')
    expect(sim.text()).toContain('The call would fail')
    expect(sim.find('[data-slot="error-description"]').text()).toBe('The limit is reached.')
    expect(buttons(w)).toContain('Send')
  })

  it('says what the status of a failed preview or read means', async () => {
    const rig = useSimulateGateway()
    rig.answers.latest = simulation({ status: 'RUNTIME_FAULT' })
    await connectWallet()
    const run = async (method: number, label: string) => {
      const w = await render({ iface: { ...iface, methods: [{ ...iface.methods[method], inputs: [] }] } })
      await w.findAll('button').find((b) => b.text() === label)?.trigger('click')
      await vi.waitFor(() => expect(w.find('[data-slot="simulation"]').exists()).toBe(true))
      return w.find('[data-slot="would-fail"]')
    }
    const failed = async (method: number, label: string) => (await run(method, label)).text()
    const call = await failed(0, 'Preview')
    expect(call).toContain('The call would fail')
    expect(call).toContain('than the domain lets one batch withdraw')
    expect(call).toContain('You can still send it.')
    const read = await failed(1, 'Read')
    expect(read).toContain('The read failed')
    expect(read).toContain('Try a smaller amount')
    expect(read).not.toContain('send it')
    rig.answers.latest = simulation()
    expect((await run(0, 'Preview')).exists()).toBe(false)
  })

  it('shows what the interface says about the method', async () => {
    const described = { ...iface.methods[0], description: 'Adds to the total.' }
    const w = await render({ iface: { ...iface, methods: [described] } })
    expect(w.find('[data-slot="method-description"]').text()).toBe('Adds to the total.')
    expect((await render()).find('[data-slot="method-description"]').exists()).toBe(false)
  })

  it('says that a preview is for the values before a change, in place of what it said about them', async () => {
    const rig = useSimulateGateway()
    rig.answers.latest = simulation({ status: 'REVERT', abortCode: 1, returnData: '000000000000002a' })
    await connectWallet()
    const w = await render()
    await w.find('#arg-amount').setValue('5')
    await w.findAll('button').find((b) => b.text() === 'Preview')?.trigger('click')
    await vi.waitFor(() => expect(w.find('[data-slot="simulation"]').exists()).toBe(true))
    expect(w.find('[data-slot="outdated"]').exists()).toBe(false)
    await w.find('#arg-amount').setValue('6')
    expect(w.find('[data-slot="outdated"]').text()).toContain('Preview again')
    expect(w.text()).not.toContain('The call would fail')
    await w.find('#arg-amount').setValue('5')
    expect(w.find('[data-slot="outdated"]').exists()).toBe(false)
    expect(w.text()).toContain('The call would fail')
  })

  it('says that a result is for the values before a change', async () => {
    const byId = { ...iface.methods[1], inputs: [{ name: 'id', type: 'u8' }] }
    const w = await render({ iface: { ...iface, methods: [byId] } })
    await w.find('#arg-id').setValue('1')
    await w.findAll('button').find((b) => b.text() === 'Read')?.trigger('click')
    await vi.waitFor(() => expect(w.find('[data-slot="simulation"]').exists()).toBe(true))
    await w.find('#arg-id').setValue('2')
    expect(w.find('[data-slot="outdated"]').text()).toContain('Read again.')
  })

  it('shows Read and no Send for a read-only method', async () => {
    await connectWallet()
    const w = await render({ iface: { ...iface, methods: [iface.methods[1]] } })
    expect(buttons(w)).toContain('Read')
    expect(buttons(w)).not.toContain('Send')
    expect(w.text()).not.toContain('L1 plasma')
    await w.findAll('button').find((b) => b.text() === 'Read')?.trigger('click')
    await vi.waitFor(() => expect(w.find('[data-slot="simulation"]').exists()).toBe(true))
    expect(w.find('[data-slot="simulation"]').text()).toContain('Result')
  })

  it('hides the deposit switch when the domain has no payable calls', async () => {
    await connectWallet()
    const w = await render({ features: { ...features, payableCalls: false } })
    expect(w.text()).not.toContain('Attach a deposit')
  })

  it('shows the deposit switch when the domain allows payable calls', async () => {
    await connectWallet()
    const w = await render()
    expect(w.text()).toContain('Attach a deposit')
  })

  it('shows the receipt check next to the sent call', async () => {
    setTrackerFactory(
      () =>
        ({
          follow: (_hash: string, onUpdate: (state: unknown) => void) => {
            onUpdate({
              sendHash: 'ab'.repeat(32),
              stage: 'received',
              receipt: result<ReceiptResult>('getReceipt success'),
              proof: { state: 'failed', reason: 'x' },
            })
            return () => undefined
          },
        }) as unknown as TxTrackerService
    )
    await connectWallet()
    const w = await render()
    await w.find('#arg-amount').setValue('5')
    await w.findAll('button').find((b) => b.text() === 'Send')?.trigger('click')
    await vi.waitFor(() => expect(w.find('[data-slot="sent"]').exists()).toBe(true))
    const sent = w.find('[data-slot="sent"]')
    await vi.waitFor(() => expect(sent.find('[data-slot="receipt-check-failed"]').exists()).toBe(true))
    expect(sent.find('[data-slot="verification-badge"]').attributes('data-state')).toBe('inconsistent')
    expect(sent.text()).toContain('Gas used (unchecked)')
  })
})
