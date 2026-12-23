import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { h } from 'vue'
import { TooltipProvider } from 'nom-ui-vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { BLOCK_TIME_SECONDS } from '@/config'
import { useDomainHeads } from '@/core'
import { ADDRESS, connectWallet, disconnectWallet } from '@/core/composables/call-test-helpers'
import { WithdrawalReadService } from '@/core/withdrawal-read-service'
import { RelayPausedError, RelayRefusedError } from '@/core/withdrawal-service'
import { setWithdrawalService } from '@/core/composables/useWithdrawals'
import type { WithdrawalService } from '@/core/withdrawal-service'
import type { Withdrawal } from '@/core'
import { useFakeClient, useFakeNode } from '../../test/helpers'
import Withdrawals from './Withdrawals.vue'

const ZNN_ASSET = '00'.repeat(22) + '14e66318c6318c6318c6'
const row = (id: string, state: Withdrawal['state']): Withdrawal => ({
  state,
  item: { outboxId: id.repeat(32), kind: 'L1_WITHDRAWAL', batchId: 5n, verified: true, recipient: 'z1qxemdeddedxplasmaxxxxxxxxxxxxxxxxsctrp', assetId: ZNN_ASSET, amount: '250000000', sourceContract: '', inputIndex: 1n, outboxIndex: 0, targetContract: null, payload: '' },
})

const domains = {
  listed: [] as number[],
  relayed: [] as number[],
  released: [] as number[],
  /** The recipient argument of each list call. */
  recipients: [] as (string | undefined)[],
  /** The signer argument of each relay and release call. */
  signers: [] as string[],
}

function fake(rows: Withdrawal[] | ((domainId: number) => Promise<Withdrawal[]>), opts: { paused?: boolean; queued?: () => boolean; relayError?: Error; more?: boolean; received?: (hash: string) => boolean } = {}) {
  const relays: string[] = []
  domains.listed.length = domains.relayed.length = domains.released.length = domains.recipients.length = domains.signers.length = 0
  const service = {
    list: async (domainId: number, recipient?: string) => {
      domains.listed.push(domainId)
      domains.recipients.push(recipient)
      return { withdrawals: typeof rows === 'function' ? await rows(domainId) : rows, more: opts.more ?? false }
    },
    relayPaused: async () => opts.paused ?? false,
    hasQueued: async () => opts.queued?.() ?? true,
    received: async (hash: string) => opts.received?.(hash) ?? false,
    relay: async (domainId: number, id: string, signer: string) => {
      if (opts.relayError) throw opts.relayError
      domains.signers.push(signer)
      domains.relayed.push(domainId)
      relays.push(id)
      return 'ef'.repeat(32)
    },
    release: async (domainId: number, signer: string) => {
      domains.signers.push(signer)
      domains.released.push(domainId)
      return 'cd'.repeat(32)
    },
  } as unknown as WithdrawalService
  setWithdrawalService(service)
  return relays
}

const mounted: { unmount(): void }[] = []

let router: ReturnType<typeof createRouter>
let height = 1000

async function render(path = '/withdrawals') {
  useFakeNode(height)
  useFakeClient({})
  router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:p(.*)*', component: { render: () => null } }] })
  await router.push(path)
  await router.isReady()
  const wrapper = mount({ render: () => h(TooltipProvider, null, () => h(Withdrawals)) }, { global: { plugins: [router] } })
  await vi.waitFor(() => expect(wrapper.find('table').exists() || /No withdrawals|could not be read/.test(wrapper.text())).toBe(true))
  await flushPromises()
  mounted.push(wrapper)
  return wrapper
}

const rows = [row('01', 'relayable'), row('02', 'queued'), row('03', 'released'), row('04', 'pending')]

/** The release button's label and whether it is off. */
const releaseButton = (w: Awaited<ReturnType<typeof render>>) => {
  const button = w.findAll('button').find((b) => /^Release/.test(b.text()))!
  return [button.text(), button.attributes('disabled') !== undefined]
}

describe('Withdrawals page', () => {
  afterEach(async () => {
    // A page left mounted would reload when the next test connects its wallet.
    mounted.splice(0).forEach((w) => w.unmount())
    setWithdrawalService(null)
    await disconnectWallet()
    vi.restoreAllMocks()
  })

  it('lists each withdrawal with its amount and state', async () => {
    await connectWallet()
    fake(rows)
    const w = await render()
    expect(w.findAll('tbody tr')).toHaveLength(4)
    expect(w.text()).toContain('2.50000000')
    expect(w.text()).toContain('ZNN')
    for (const label of ['Ready to relay', 'Queued for release', 'Released', 'Waiting for the batch']) {
      expect(w.text()).toContain(label)
    }
  })

  it('shows a gateway badge on every row, whatever the gateway says is verified', async () => {
    await connectWallet()
    fake(rows)
    const w = await render()
    const states = w.findAll('tbody [data-slot="verification-badge"]').map((b) => b.attributes('data-state'))
    expect(states).toEqual(['gateway', 'gateway', 'gateway', 'gateway'])
  })

  it('offers Relay only for a withdrawal that is ready', async () => {
    await connectWallet()
    fake(rows)
    const w = await render()
    const relayButtons = w.findAll('tbody button').filter((b) => b.text().includes('Relay'))
    expect(relayButtons).toHaveLength(1)
    expect(w.find('tr[data-state="relayable"] button').exists()).toBe(true)
    expect(w.find('tr[data-state="queued"] button').exists()).toBe(false)
  })

  it('shows a withdrawal whose batch is not final as waiting for finality, with no Relay, and counts it', async () => {
    await connectWallet()
    fake([row('05', 'awaitingFinality'), row('01', 'relayable')])
    const w = await render()
    expect(w.find('tr[data-state="awaitingFinality"]').text()).toContain('Waiting for finality')
    expect(w.find('tr[data-state="awaitingFinality"] button').exists()).toBe(false)
    expect(w.findAll('tbody button').filter((b) => b.text().includes('Relay'))).toHaveLength(1)
    expect(w.text()).toContain('1 ready to relay, 1 waiting for finality, 0 queued')
  })

  it('relays the chosen withdrawal and shows the sent hash', async () => {
    await connectWallet()
    const relays = fake(rows)
    const w = await render()
    await w.find('tr[data-state="relayable"] button').trigger('click')
    await vi.waitFor(() => expect(w.find('[data-slot="withdrawal-sent"]').exists()).toBe(true))
    expect(relays).toEqual(['01'.repeat(32)])
    expect(domains.signers).toEqual([ADDRESS])
  })

  it('disables Relay and says why when relaying is paused', async () => {
    await connectWallet()
    fake(rows, { paused: true })
    const w = await render()
    expect(w.find('[data-slot="relay-paused"]').text()).toContain('while the pause lasts')
    expect(w.find('[data-slot="relay-paused"] a').attributes('href')).toBe('/network')
    expect(w.find('tr[data-state="relayable"] button').attributes('disabled')).toBeDefined()
    expect(releaseButton(w)).toEqual(['Release withdrawals', true])
  })

  it('offers a release only while the domain has something queued, whoever it is for', async () => {
    await connectWallet()
    fake([row('03', 'released')])
    expect(releaseButton(await render())).toEqual(['Release withdrawals', false])
    fake([row('02', 'queued')], { queued: () => false })
    expect(releaseButton(await render())).toEqual(['Release withdrawals', true])
  })

  it('sends nothing, shows the pause and disables Relay when the pause starts after the list loaded', async () => {
    await connectWallet()
    const relays = fake(rows, { relayError: new RelayPausedError('Settlement has relaying paused for this domain, so it would refuse this relay.') })
    const w = await render()
    expect(w.find('[data-slot="relay-paused"]').exists()).toBe(false)
    await w.find('tr[data-state="relayable"] button').trigger('click')
    await vi.waitFor(() => expect(w.find('[data-slot="relay-paused"]').exists()).toBe(true))
    expect(relays).toEqual([])
    expect(w.find('tr[data-state="relayable"] button').attributes('disabled')).toBeDefined()
  })

  it('leaves Relay enabled when a relay flag is still set after its end height', async () => {
    await connectWallet()
    fake(rows)
    const reads = new WithdrawalReadService({
      gateway: {} as never,
      reads: {
        getPauseState: async () => ({ global: null, domains: [{ domainId: 1, relayPaused: true, relayEndHeight: 90 }] }) as never,
        getFrontierHeight: async () => 100,
      } as never,
    })
    setWithdrawalService({
      list: async () => ({ withdrawals: rows, more: false }),
      relayPaused: (domainId: number) => reads.relayPaused(domainId),
      hasQueued: async () => true,
    } as unknown as WithdrawalService)
    const w = await render()
    expect(w.find('[data-slot="relay-paused"]').exists()).toBe(false)
    expect(w.find('tr[data-state="relayable"] button').attributes('disabled')).toBeUndefined()
  })

  it('shows why a relay was refused before any send', async () => {
    await connectWallet()
    fake(rows, { relayError: new RelayRefusedError('The inclusion proof does not rebuild the outbox root the gateway named.') })
    const w = await render()
    await w.find('tr[data-state="relayable"] button').trigger('click')
    await vi.waitFor(() => expect(w.find('[data-slot="withdrawal-error"]').exists()).toBe(true))
    expect(w.find('[data-slot="withdrawal-error"]').text()).toContain('does not rebuild')
    expect(w.find('[data-slot="relay-paused"]').exists()).toBe(false)
    expect(w.find('tr[data-state="relayable"] button').attributes('disabled')).toBeUndefined()
  })

  it('says there is nothing to show when the address has no withdrawals', async () => {
    await connectWallet()
    fake([])
    const w = await render()
    expect(w.text()).toContain('No withdrawals are addressed to this address.')
  })

  it('lists, relays and releases in the domain of ?domain=, not the settings domain', async () => {
    await connectWallet()
    fake(rows)
    const w = await render('/withdrawals?domain=2')
    expect(domains.listed).toEqual([2])
    await w.find('tr[data-state="relayable"] button').trigger('click')
    await vi.waitFor(() => expect(w.find('[data-slot="withdrawal-sent"]').exists()).toBe(true))
    await flushPromises()
    expect(domains.relayed).toEqual([2])
    expect(domains.listed).toEqual([2, 2])
    await w.findAll('button').find((b) => b.text().includes('Release withdrawals'))!.trigger('click')
    await flushPromises()
    expect(domains.released).toEqual([2])
  })

  it('uses the default domain without ?domain=', async () => {
    await connectWallet()
    fake(rows)
    await render('/withdrawals')
    expect(domains.listed).toEqual([1])
  })

  it.each(['abc', '-2', '1.5'])('falls back to the default domain for ?domain=%s', async (value) => {
    await connectWallet()
    fake(rows)
    await render(`/withdrawals?domain=${value}`)
    expect(domains.listed).toEqual([1])
  })

  it('keeps the refusal message of a relay and does not reload the list', async () => {
    await connectWallet()
    fake(rows, { relayError: new RelayRefusedError('Refused for the test.') })
    const w = await render('/withdrawals?domain=2')
    await w.find('tr[data-state="relayable"] button').trigger('click')
    await vi.waitFor(() => expect(w.find('[data-slot="withdrawal-error"]').exists()).toBe(true))
    await flushPromises()
    expect(w.find('[data-slot="withdrawal-error"]').text()).toContain('Refused for the test.')
    expect(domains.listed).toEqual([2])
  })

  it('writes the chosen domain to the query from the select', async () => {
    await connectWallet()
    fake(rows)
    const w = await render('/withdrawals')
    w.findComponent({ name: 'DomainSelect' }).vm.$emit('update:modelValue', 4)
    await flushPromises()
    expect(router.currentRoute.value.query.domain).toBe('4')
    expect(domains.listed).toEqual([1, 4])
  })

  it('reloads when the page domain changes', async () => {
    await connectWallet()
    fake(rows)
    await render('/withdrawals?domain=1')
    await router.push('/withdrawals?domain=2')
    await flushPromises()
    expect(domains.listed).toEqual([1, 2])
  })

  it('keeps the rows of the current domain when a relay in another domain resolves late', async () => {
    await connectWallet()
    const byDomain = (domainId: number) => (domainId === 1 ? [row('0a', 'relayable')] : [row('0b', 'queued')])
    fake(async (domainId) => byDomain(domainId))
    const w = await render('/withdrawals?domain=1')
    let finish: (hash: string) => void = () => undefined
    const service = {
      list: async (domainId: number) => ({ withdrawals: byDomain(domainId), more: false }),
      relayPaused: async () => false,
      hasQueued: async () => true,
      relay: (domainId: number) => {
        domains.relayed.push(domainId)
        return new Promise<string>((resolve) => (finish = resolve))
      },
      release: async () => 'cd'.repeat(32),
    } as unknown as WithdrawalService
    setWithdrawalService(service)
    await w.find('tr[data-state="relayable"] button').trigger('click')
    await router.push('/withdrawals?domain=2')
    await flushPromises()
    expect(w.find('tr[data-state="queued"]').exists()).toBe(true)
    finish('ef'.repeat(32))
    await flushPromises()
    expect(domains.relayed).toEqual([1])
    expect(w.find('tr[data-state="queued"]').exists()).toBe(true)
    expect(w.find('tr[data-state="relayable"]').exists()).toBe(false)
  })

  it('removes the rows of the previous domain when the new domain fails to load', async () => {
    await connectWallet()
    const relays = fake(async (domainId) => {
      if (domainId === 2) throw new Error('boom')
      return [row('0a', 'relayable')]
    })
    const w = await render('/withdrawals?domain=1')
    expect(w.find('tr[data-state="relayable"]').exists()).toBe(true)
    await router.push('/withdrawals?domain=2')
    await flushPromises()
    expect(w.find('[data-slot="withdrawal-load-error"]').text()).toBe('The withdrawals could not be read: boom')
    expect(w.find('tr[data-state="relayable"]').exists()).toBe(false)
    expect(relays).toEqual([])
  })

  it('removes the rows of the previous domain while the new domain loads', async () => {
    await connectWallet()
    let release: (rows: Withdrawal[]) => void = () => undefined
    fake((domainId) =>
      domainId === 2 ? new Promise<Withdrawal[]>((resolve) => (release = resolve)) : Promise.resolve([row('0a', 'relayable')])
    )
    const w = await render('/withdrawals?domain=1')
    expect(w.find('tr[data-state="relayable"]').exists()).toBe(true)
    expect(w.find('[data-slot="withdrawal-counts"]').text()).toMatch(/^1\s+ready to relay/)
    await router.push('/withdrawals?domain=2')
    await flushPromises()
    expect(w.find('tr[data-state="relayable"]').exists()).toBe(false)
    expect(w.text()).toContain('Reading the outbox.')
    expect(w.find('[data-slot="withdrawal-counts"]').exists()).toBe(false)
    release([row('0b', 'relayable')])
    await flushPromises()
    expect(w.find('tr[data-state="relayable"]').exists()).toBe(true)
  })

  it('asks for a wallet when none is connected', async () => {
    fake(rows)
    const w = await render()
    expect(w.text()).toContain('Connect a wallet')
  })

  it('lists with the connected address while Mine only is on, and with none once it is off', async () => {
    await connectWallet()
    fake(rows)
    const w = await render()
    expect(domains.recipients[0]).toBe(ADDRESS)
    await w.find('button[role="switch"]').trigger('click')
    await flushPromises()
    expect(domains.recipients.at(-1)).toBeUndefined()
    expect(w.findAll('tbody tr')).toHaveLength(4)
  })

  it('turns Mine only on when a wallet connects and off when it disconnects', async () => {
    fake(rows)
    const w = await render()
    expect(w.find('button[role="switch"]').exists()).toBe(false)
    await connectWallet()
    await flushPromises()
    expect(w.find('button[role="switch"]').attributes('aria-checked')).toBe('true')
    expect(domains.recipients.at(-1)).toBe(ADDRESS)
    await disconnectWallet()
    await flushPromises()
    expect(domains.recipients.at(-1)).toBeUndefined()
    expect(w.find('button[role="switch"]').exists()).toBe(false)
  })

  it('lists every withdrawal of the domain with no wallet', async () => {
    fake(rows)
    const w = await render()
    expect(w.findAll('tbody tr')).toHaveLength(4)
    expect(domains.recipients).toEqual([undefined])
    expect(w.find('tr[data-state="relayable"] button').attributes('disabled')).toBeDefined()
    expect(w.findAll('button').find((b) => b.text().includes('Release withdrawals'))!.attributes('disabled')).toBeDefined()
    expect(w.find('button[role="switch"]').exists()).toBe(false)
  })

  it('says when the list stops early', async () => {
    await connectWallet()
    fake(rows, { more: true })
    expect((await render()).find('[data-slot="withdrawals-more"]').exists()).toBe(true)
    fake(rows, { more: false })
    expect((await render()).find('[data-slot="withdrawals-more"]').exists()).toBe(false)
  })

  it('says no withdrawals are among the newest outbox messages', async () => {
    await connectWallet()
    fake([], { more: true })
    expect((await render()).text()).toContain('No withdrawals among the newest outbox messages.')
  })

  it('shows the stop notice with Mine only on, off and with no wallet', async () => {
    await connectWallet()
    fake(rows, { more: true })
    const page = await render()
    expect(page.find('[data-slot="withdrawals-more"]').exists()).toBe(true)
    await page.find('button[role="switch"]').trigger('click')
    await flushPromises()
    expect(domains.recipients.at(-1)).toBeUndefined()
    expect(page.find('[data-slot="withdrawals-more"]').exists()).toBe(true)
    await disconnectWallet()
    fake(rows, { more: true })
    expect((await render()).find('[data-slot="withdrawals-more"]').exists()).toBe(true)
  })

  it('names the address in the empty state when Mine only is on and the list is complete', async () => {
    await connectWallet()
    fake([])
    expect((await render()).text()).toContain('No withdrawals are addressed to this address.')
  })

  it('says the domain has no withdrawals when there is no wallet and the list is complete', async () => {
    fake([])
    expect((await render()).text()).toContain('No withdrawals in this domain.')
  })

  describe('as the chain moves', () => {
    async function momentum() {
      useFakeNode(++height)
      await vi.advanceTimersByTimeAsync(BLOCK_TIME_SECONDS * 1000)
      await flushPromises()
    }

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    })
    afterEach(() => {
      vi.useRealTimers()
      useDomainHeads().heads.value = {}
    })

    it('follows a withdrawal to its release, then stops reading', async () => {
      await connectWallet()
      let state: Withdrawal['state'] = 'pending'
      const queued = vi.fn(() => false)
      fake(async () => [row('01', state)], { queued })
      const w = await render()
      for (state of ['awaitingFinality', 'relayable', 'queued', 'released'] as const) {
        queued.mockClear()
        await momentum()
        expect(queued).toHaveBeenCalledOnce()
        expect(w.find('tbody tr').attributes('data-state')).toBe(state)
        expect(w.find('tbody button').exists()).toBe(state === 'relayable')
      }
      const reads = domains.listed.length
      await momentum()
      expect(domains.listed).toHaveLength(reads)
    })

    it('keeps Relay off until Settlement has received the relay, however long that takes', async () => {
      await connectWallet()
      const state: Record<string, Withdrawal['state']> = { '01': 'relayable', '02': 'relayable' }
      const received = new Set<string>()
      fake(async () => Object.entries(state).map(([id, now]) => row(id, now)), { received: (hash) => received.has(hash) })
      const w = await render()
      const buttons = () => w.findAll('tbody tr').map((r) => r.find('button').exists() && [r.find('button').text(), r.find('button').attributes('disabled') !== undefined])
      await w.find('tbody button').trigger('click')
      await flushPromises()
      for (let i = 0; i < 6; i++) {
        expect(buttons()).toEqual([['Relay sent', true], ['Relay', false]])
        await momentum()
      }
      state['01'] = 'queued'
      received.add('ef'.repeat(32))
      await momentum()
      expect(buttons()).toEqual([false, ['Relay', false]])
    })

    it('offers Relay again after Settlement refused it', async () => {
      await connectWallet()
      fake([row('01', 'relayable')], { received: () => true })
      const w = await render()
      await w.find('tbody button').trigger('click')
      await flushPromises()
      expect(w.find('tbody button').text()).toBe('Relay sent')
      await momentum()
      expect(w.find('tbody button').text()).toBe('Relay')
      expect(w.find('tbody button').attributes('disabled')).toBeUndefined()
    })

    it('keeps the release off until Settlement has received it, then offers it for what is left', async () => {
      await connectWallet()
      let left = true
      let received = false
      fake([row('03', 'released')], { queued: () => left, received: () => received })
      const w = await render()
      const button = () => w.findAll('button').find((b) => /^Release/.test(b.text()))!
      await button().trigger('click')
      await flushPromises()
      for (let i = 0; i < 6; i++) {
        expect(releaseButton(w)).toEqual(['Release sent', true])
        await momentum()
      }
      received = true
      await momentum()
      expect(releaseButton(w)).toEqual(['Release withdrawals', false])
      left = false
      await momentum()
      expect(releaseButton(w)).toEqual(['Release withdrawals', true])
      expect(domains.released).toEqual([1])
    })

    it('follows the release queue while none of its rows can change, without reading them again', async () => {
      await connectWallet()
      let queued = false
      fake([row('03', 'released')], { queued: () => queued })
      const w = await render()
      const reads = domains.listed.length
      expect(releaseButton(w)).toEqual(['Release withdrawals', true])
      queued = true
      await momentum()
      expect(releaseButton(w)).toEqual(['Release withdrawals', false])
      expect(domains.listed).toHaveLength(reads)
    })

    it('keeps a release of one domain off the button of another', async () => {
      await connectWallet()
      fake([row('02', 'queued')])
      const w = await render('/withdrawals?domain=2')
      await w.findAll('button').find((b) => /^Release/.test(b.text()))!.trigger('click')
      await flushPromises()
      expect(releaseButton(w)).toEqual(['Release sent', true])
      await router.replace('/withdrawals?domain=3')
      await flushPromises()
      expect(releaseButton(w)).toEqual(['Release withdrawals', false])
      await router.replace('/withdrawals?domain=2')
      await flushPromises()
      expect(releaseButton(w)).toEqual(['Release sent', true])
    })

    it('keeps the rows and the sent hash when a read fails', async () => {
      await connectWallet()
      let down = false
      fake(async () => {
        if (down) throw new Error('boom')
        return [row('01', 'relayable')]
      })
      const w = await render()
      await w.find('tbody button').trigger('click')
      await vi.waitFor(() => expect(w.find('[data-slot="withdrawal-sent"]').exists()).toBe(true))
      await flushPromises()
      down = true
      const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      await momentum()
      expect(logged).toHaveBeenCalled()
      expect(w.findAll('tbody tr')).toHaveLength(1)
      expect(w.find('[data-slot="withdrawal-sent"]').exists()).toBe(true)
      expect(w.find('[data-slot="withdrawal-error"]').exists()).toBe(false)
    })

    it('says nothing of a list it could not read, and reads it again with the next momentum', async () => {
      await connectWallet()
      let down = true
      fake(async () => {
        if (down) throw new Error('boom')
        return []
      })
      const w = await render()
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      for (let i = 0; i < 2; i++) {
        expect(w.find('[data-slot="withdrawal-load-error"]').text()).toBe('The withdrawals could not be read: boom')
        expect(w.text()).not.toMatch(/No withdrawals|Reading the outbox/)
        await momentum()
      }
      down = false
      await momentum()
      expect(w.find('[data-slot="withdrawal-load-error"]').exists()).toBe(false)
      expect(w.text()).toContain('No withdrawals are addressed to this address.')
    })

    it('offers the release while the list cannot be read', async () => {
      await connectWallet()
      fake(async () => {
        throw new Error('boom')
      })
      const w = await render()
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      await momentum()
      expect(releaseButton(w)).toEqual(['Release withdrawals', false])
      await w.findAll('button').find((b) => /^Release/.test(b.text()))!.trigger('click')
      await flushPromises()
      expect(domains.released).toEqual([1])
    })

    it('keeps the refusal message of a relay while it follows the list', async () => {
      await connectWallet()
      fake(rows, { relayError: new RelayRefusedError('Refused for the test.') })
      const w = await render()
      await w.find('tr[data-state="relayable"] button').trigger('click')
      await vi.waitFor(() => expect(w.find('[data-slot="withdrawal-error"]').exists()).toBe(true))
      const reads = domains.listed.length
      await momentum()
      expect(domains.listed).toHaveLength(reads + 1)
      expect(w.find('[data-slot="withdrawal-error"]').text()).toContain('Refused for the test.')
    })

    it('reads the list again when the domain has a new batch', async () => {
      fake([row('03', 'released')])
      await render()
      const head = useDomainHeads().heads.value[1]
      const reads = domains.listed.length
      useDomainHeads().heads.value = { 1: { ...head, latest: { ...head.latest!, batchId: head.latest!.batchId + 1n } } }
      await flushPromises()
      expect(domains.listed).toHaveLength(reads + 1)
    })

    it('reads it once more with the next momentum when the read for a new batch failed', async () => {
      const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const rows = [row('03', 'released')]
      let down = false
      fake(async () => {
        if (down) throw new Error('timeout')
        return [...rows]
      })
      const w = await render()
      const head = useDomainHeads().heads.value[1]
      down = true
      rows.unshift(row('04', 'released'))
      useDomainHeads().heads.value = { 1: { ...head, latest: { ...head.latest!, batchId: head.latest!.batchId + 1n } } }
      await flushPromises()
      expect(w.findAll('tbody tr')).toHaveLength(1)
      down = false
      await momentum()
      expect(w.findAll('tbody tr')).toHaveLength(2)
      const reads = domains.listed.length
      await momentum()
      expect(domains.listed).toHaveLength(reads)
      logged.mockRestore()
    })
  })
})
