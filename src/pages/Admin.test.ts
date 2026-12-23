import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { h } from 'vue'
import { TooltipProvider } from 'nom-ui-vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { Hash, SettlementTimeChallenge } from 'znn-typescript-sdk'
import { SettlementService, ZenonService, useNetwork, useSettings } from '@/core'
import { fakeZenonService } from '../../test/rpc-fixture'
import { DEVNET_ADMIN, connectWallet, disconnectWallet, setNodeChain } from '@/core/composables/call-test-helpers'
import { useNavItems } from '@/nav'
import { BLOCK_TIME_SECONDS, NETWORK_RULES } from '@/config'
import { actionFor } from '@/core/admin-actions'
import { AdminSendError } from '@/core/admin-service'
import { setAdminService } from '@/core/composables/useAdmin'
import type { AdminService } from '@/core/admin-service'
import Admin from './Admin.vue'

let height = 1000
const mounted: { unmount(): void }[] = []

async function render() {
  // The page polls the node for its height; the node stays on the chain the test set.
  const chainIdentifier = useNetwork().nodeChainId.value ?? undefined
  vi.spyOn(ZenonService, 'getInstance').mockReturnValue({
    ensureInitialized: async () => undefined,
    getZenon: () => ({ ledger: { getFrontierMomentum: async () => ({ height, chainIdentifier }) } }),
  } as never)
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:p(.*)*', component: { render: () => null } }] })
  const wrapper = mount({ render: () => h(TooltipProvider, null, () => h(Admin)) }, { global: { plugins: [router] } })
  mounted.push(wrapper)
  await flushPromises()
  return wrapper
}

describe('Admin page', () => {
  beforeEach(() => {
    const { service } = fakeZenonService(1000)
    vi.spyOn(SettlementService, 'getInstance').mockReturnValue(new SettlementService(service))
  })
  afterEach(async () => {
    // A page left mounted would keep polling the node.
    mounted.splice(0).forEach((w) => w.unmount())
    vi.useRealTimers()
    await useSettings().reset()
    await disconnectWallet()
    await setNodeChain(null)
    setAdminService(null)
    vi.restoreAllMocks()
  })

  const HASH = 'cd'.repeat(32)
  const texts = { znnPerByteOfPayload: '100', znnPerByteOfState: '200', fallbackDelay: '10' }

  /** An AdminService whose send and pause run `send`, and whose saved proposals come from `saved`. */
  function fakeAdmin(send: () => Promise<string>, saved: (key: string) => Promise<unknown> = async () => null) {
    setAdminService({
      parse: (a: ReturnType<typeof actionFor>, t: Record<string, string>) => ({ params: a.parse(t as never, NETWORK_RULES[69]), hashed: { key: 'k', hash: 'h' } }),
      send,
      pause: send,
      saved,
    } as unknown as AdminService)
  }

  async function fillAndSend(w: Awaited<ReturnType<typeof render>>) {
    for (const [key, value] of Object.entries(texts)) await w.find(`#a-${key}`).setValue(value)
    await flushPromises()
    await w.findAll('[data-slot="admin-action"] button').find((b) => /Propose|Execute|Replace/.test(b.text()))?.trigger('click')
    await flushPromises()
  }

  it('turns away a visitor who is not the administrator and names the administrator', async () => {
    await setNodeChain(69)
    await connectWallet()
    const w = await render()
    expect(w.find('[data-slot="admin-denied"]').exists()).toBe(true)
    expect(w.find('[data-slot="admin-denied"]').text()).toContain('Connect the wallet account')
    expect(w.find('[data-slot="admin-denied"]').text()).toContain(DEVNET_ADMIN)
    expect(w.find('[data-slot="admin-action"]').exists()).toBe(false)
    expect(w.find('[data-slot="pause-panel"]').exists()).toBe(false)
  })

  it('keeps the area closed on a chain whose administrator the console does not know', async () => {
    await setNodeChain(7)
    await connectWallet(DEVNET_ADMIN)
    const w = await render()
    expect(w.find('[data-slot="admin-denied"]').text()).toContain("does not know Settlement's administrator on chain 7, so it sends no administrator change.")
    expect(w.find('[data-slot="admin-action"]').exists()).toBe(false)
  })

  it('shows the pending challenges, the pause panel and the action forms to the administrator', async () => {
    await setNodeChain(69)
    await connectWallet(DEVNET_ADMIN)
    const w = await render()
    expect(w.find('[data-slot="admin-denied"]').exists()).toBe(false)
    await vi.waitFor(() => expect(w.find('[data-slot="time-challenges"]').exists()).toBe(true))
    expect(w.text()).toContain('SetAssetConfig/3/')
    expect(w.find('[data-slot="pause-panel"]').exists()).toBe(true)
    expect(w.find('[data-slot="pause-table"]').exists()).toBe(true)
    expect(w.find('[data-slot="admin-action"]').exists()).toBe(true)
  })

  it('counts a pending challenge down with each momentum', async () => {
    const settlement = SettlementService.getInstance()
    vi.spyOn(settlement, 'getFrontierHeight').mockImplementation(async () => height)
    vi.spyOn(settlement, 'getTimeChallenges').mockResolvedValue({
      count: 1,
      list: [new SettlementTimeChallenge('SetPeripheryConfig', Hash.parse(HASH), height - 4, height + 2, height + 1000, false)],
    } as never)
    await setNodeChain(69)
    await connectWallet(DEVNET_ADMIN)
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const w = await render()
    const remaining = () => w.find('[data-slot="time-challenges"]').text()
    expect(remaining()).toContain('2 momentums')
    for (const want of ['1 momentums', 'Ready to apply']) {
      height++
      await vi.advanceTimersByTimeAsync(BLOCK_TIME_SECONDS * 1000)
      await flushPromises()
      expect(remaining()).toContain(want)
    }
  })

  describe('Open on a pending challenge', () => {
    const ASSET = '00'.repeat(22) + '14e66318c6318c6318c6'
    const LIMIT = { domainId: '3', assetId: ASSET, maxBatchWithdrawal: '500' }
    const values = (w: Awaited<ReturnType<typeof render>>) =>
      Object.fromEntries(w.findAll('[data-slot="admin-action"] input').map((i) => [i.attributes('id')!.slice(2), (i.element as HTMLInputElement).value]))
    const scrolled = vi.fn()

    /** The page over two pending challenges, with `saved` as what this browser sent. */
    async function renderWith(saved: (key: string) => Promise<unknown>) {
      const pending = (key: string) => new SettlementTimeChallenge(key, Hash.parse(HASH), 990, 1100, 2100, false)
      vi.spyOn(SettlementService.getInstance(), 'getTimeChallenges').mockResolvedValue({
        count: 2,
        list: [pending(`SetAssetConfig/3/${ASSET}`), pending('SetDomainConfig/4')],
      } as never)
      await setNodeChain(69)
      await connectWallet(DEVNET_ADMIN)
      fakeAdmin(async () => HASH, saved)
      const w = await render()
      scrolled.mockReset()
      w.find('[data-slot="admin-action"]').element.parentElement!.scrollIntoView = scrolled
      const open = async (row: number) => {
        await w.findAll('[data-slot="time-challenges"] button')[row].trigger('click')
        await flushPromises()
      }
      return { w, open }
    }

    it('brings its form into view with the domain and asset it names', async () => {
      const { w, open } = await renderWith(async () => ({ texts: LIMIT, hash: 'ef'.repeat(32) }))
      await open(0)
      expect(w.find('[data-slot="admin-action"]').text()).toContain('Set an asset limit')
      expect(values(w)).toEqual({ domainId: '3', assetId: ASSET, maxBatchWithdrawal: '' })
      expect(scrolled).toHaveBeenCalledTimes(1)
    })

    it('fills in every value when this browser sent the proposal', async () => {
      const { w, open } = await renderWith(async (key) => (key.startsWith('SetAssetConfig') ? { texts: LIMIT, hash: HASH } : null))
      await open(0)
      expect(values(w)).toEqual(LIMIT)
    })

    it('keeps the values of an earlier Open out of the form of a later one', async () => {
      const waiting: ((saved: unknown) => void)[] = []
      const { w, open } = await renderWith((key) =>
        key.startsWith('SetAssetConfig') ? new Promise((resolve) => waiting.push(resolve)) : Promise.resolve(null)
      )
      await open(0)
      await open(1)
      waiting.forEach((resolve) => resolve({ texts: LIMIT, hash: HASH }))
      await flushPromises()
      expect(values(w)).toEqual({ domainId: '4', withdrawalDelay: '', runtimeUpgradeDelay: '' })
    })
  })

  it('shows a lifted pause as a cooldown from the network cooldown on the admin page', async () => {
    const { service } = fakeZenonService(1000, {
      'embedded.settlement.getPauseState': {
        global: { submitPaused: false, relayPaused: false, submitEndHeight: 960, relayEndHeight: 0 },
        domains: [],
      },
    })
    vi.spyOn(SettlementService, 'getInstance').mockReturnValue(new SettlementService(service))
    await setNodeChain(69)
    await connectWallet(DEVNET_ADMIN)
    const w = await render()
    await vi.waitFor(() => expect(w.find('[data-slot="pause-table"]').exists()).toBe(true))
    expect(w.find('[data-slot="pause-table"]').text()).toContain('Cooldown, ends at height 1020')
  })

  it('tells the administrator to check the signer', async () => {
    await setNodeChain(69)
    await connectWallet(DEVNET_ADMIN)
    const w = await render()
    expect(w.find('[data-slot="admin-signer"]').text()).toContain(DEVNET_ADMIN)
  })

  it('labels the send link as sent after a confirmed send', async () => {
    await setNodeChain(69)
    await connectWallet(DEVNET_ADMIN)
    fakeAdmin(async () => HASH)
    const w = await render()
    await fillAndSend(w)
    expect(w.find('[data-slot="admin-sent"]').text()).toContain('Sent.')
  })

  it('does not call a refused send sent, and keeps its link', async () => {
    await setNodeChain(69)
    await connectWallet(DEVNET_ADMIN)
    fakeAdmin(async () => {
      throw new AdminSendError('Settlement refused this send, so nothing changed.', HASH, true)
    })
    const w = await render()
    await fillAndSend(w)
    const sent = w.find('[data-slot="admin-sent"]')
    expect(sent.text()).not.toContain('Sent.')
    expect(sent.text()).toContain('Published, refused')
    expect(sent.find('a').attributes('href')).toBe(`/tx/${HASH}`)
    expect(w.text()).toContain('Settlement refused this send')
  })

  it('labels a send with an unknown result as unknown, not refused', async () => {
    await setNodeChain(69)
    await connectWallet(DEVNET_ADMIN)
    fakeAdmin(async () => {
      throw new AdminSendError('Settlement has not received this send, so the console cannot tell.', HASH)
    })
    const w = await render()
    await fillAndSend(w)
    const sent = w.find('[data-slot="admin-sent"]')
    expect(sent.text()).toContain('Published, result unknown')
    expect(sent.text()).not.toContain('refused')
  })

  it('keeps the pause waiting line and the form waiting label apart', async () => {
    await setNodeChain(69)
    await connectWallet(DEVNET_ADMIN)
    let release: (hash: string) => void = () => undefined
    fakeAdmin(() => new Promise((resolve) => (release = resolve)))
    const w = await render()
    const formButtons = () => w.findAll('[data-slot="admin-action"] button').map((b) => b.text())

    await w.findAll('[data-slot="pause-panel"] button').find((b) => b.text() === 'Resume')?.trigger('click')
    await flushPromises()
    expect(w.find('[data-slot="pause-waiting"]').exists()).toBe(true)
    expect(formButtons().some((t) => t.includes('Waiting'))).toBe(false)
    release(HASH)
    await flushPromises()

    for (const [key, value] of Object.entries(texts)) await w.find(`#a-${key}`).setValue(value)
    await flushPromises()
    await w.findAll('[data-slot="admin-action"] button').find((b) => /Propose/.test(b.text()))?.trigger('click')
    await flushPromises()
    expect(w.find('[data-slot="pause-waiting"]').exists()).toBe(false)
    expect(formButtons().some((t) => t.includes('Waiting'))).toBe(true)
    release(HASH)
    await flushPromises()
  })

  it('warns before relay is paused and keeps the pause button disabled until confirmed', async () => {
    await setNodeChain(69)
    await connectWallet(DEVNET_ADMIN)
    const w = await render()
    expect(w.find('[data-slot="relay-warning"]').exists()).toBe(false)
    await w.find('#s-relay').trigger('click')
    await flushPromises()
    expect(w.find('[data-slot="relay-warning"]').exists()).toBe(true)
    const pause = () => w.findAll('[data-slot="pause-panel"] button').find((b) => b.text() === 'Pause')
    expect(pause()?.attributes('disabled')).toBeDefined()
    await w.find('#relay-confirm').trigger('click')
    await flushPromises()
    expect(pause()?.attributes('disabled')).toBeUndefined()
  })
})

describe('navigation', () => {
  afterEach(async () => {
    await useSettings().reset()
    await disconnectWallet()
    await setNodeChain(null)
  })

  const items = () => {
    let list: ReturnType<typeof useNavItems> | null = null
    mount({ setup: () => { list = useNavItems(); return () => null } })
    return list as unknown as ReturnType<typeof useNavItems>
  }

  it('lists the admin entry only for the administrator', async () => {
    await connectWallet()
    expect(items().value.some((i) => i.to === '/admin')).toBe(false)
    await setNodeChain(69)
    await connectWallet(DEVNET_ADMIN)
    expect(items().value.some((i) => i.to === '/admin')).toBe(true)
    expect(items().value.find((i) => i.to === '/admin')?.requires).toBe('admin')
  })

  it('lists Deploy always and Withdrawals only with a connected wallet', async () => {
    const has = (to: string) => items().value.some((i) => i.to === to)
    expect(has('/deploy')).toBe(true)
    expect(has('/withdrawals')).toBe(false)
    await connectWallet()
    expect(has('/withdrawals')).toBe(true)
  })
})
