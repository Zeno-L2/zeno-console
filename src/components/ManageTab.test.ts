import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { h } from 'vue'
import { TooltipProvider } from 'nom-ui-vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { ADDRESS, CONTRACT_ID, connectWallet, disconnectWallet } from '@/core/composables/call-test-helpers'
import ManageTab from './ManageTab.vue'

const features = { upgrade: true, ownershipTransfer: true, storageQuota: true, payableCalls: true, deposits: true, nativeAddresses: false }
const method = (name: string, payable: boolean) => ({ name, selector: '', payable, readonly: false, inputs: [], outputs: [] })
/** An interface with `methods` and no deposit handler. */
const ifaceWith = (...methods: ReturnType<typeof method>[]) => ({ methods, on_deposit: null })
const view = {
  codeHash: '22'.repeat(32), sourceCodeHash: '33'.repeat(32), upgradePolicy: 'OWNER_UPGRADEABLE', owner: ADDRESS,
  ownerCaller: '44'.repeat(32), quota: { purchased: 0n, used: 0n }, nativeAddress: null,
}

async function render(props: Record<string, unknown> = {}) {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:p(.*)*', component: { render: () => null } }] })
  const wrapper = mount(
    { render: () => h(TooltipProvider, null, () => h(ManageTab, { domainId: 1, contractId: CONTRACT_ID, view, check: { proofs: 3, rootChecked: true, pathsChecked: true }, features, ...props } as never)) },
    { global: { plugins: [router] } }
  )
  await flushPromises()
  return wrapper
}

const slots = (w: ReturnType<typeof mount>) =>
  ['manage-deposit', 'manage-storage', 'manage-ownership', 'manage-upgrade'].filter((s) => w.find(`[data-slot="${s}"]`).exists())

describe('ManageTab', () => {
  afterEach(async () => {
    await disconnectWallet()
    vi.restoreAllMocks()
  })

  it('shows every action to the owner when every flag is set', async () => {
    await connectWallet()
    expect(slots(await render())).toEqual(['manage-deposit', 'manage-storage', 'manage-ownership', 'manage-upgrade'])
  })

  it('hides the action of each unset flag', async () => {
    await connectWallet()
    expect(slots(await render({ features: { ...features, deposits: false } }))).not.toContain('manage-deposit')
    expect(slots(await render({ features: { ...features, storageQuota: false } }))).not.toContain('manage-storage')
    expect(slots(await render({ features: { ...features, ownershipTransfer: false } }))).not.toContain('manage-ownership')
    expect(slots(await render({ features: { ...features, upgrade: false } }))).not.toContain('manage-upgrade')
  })

  it('says before a deposit that the contract takes none without a call, and which methods take one', async () => {
    await connectWallet()
    const w = await render({ iface: ifaceWith(method('fund', true), method('vote', false), method('tip', true)) })
    const card = w.find('[data-slot="manage-deposit"]')
    expect(card.find('[data-slot="no-deposit-handler"]').text()).toContain('takes no deposit without a call')
    expect(card.text()).toMatch(/It takes one with\s+fund, tip\./)
    expect(card.find('input').exists()).toBe(false)
    const unpaid = await render({ iface: ifaceWith(method('vote', false)) })
    expect(unpaid.find('[data-slot="no-deposit-handler"]').text()).not.toContain('Call tab')
  })

  it.each([
    ['whose interface has a deposit handler', { ...ifaceWith(), on_deposit: { name: 'deposit', outputs: [] } }],
    ['without an interface', null],
  ])('offers a deposit to a contract %s', async (_name, loaded) => {
    await connectWallet()
    const w = await render({ iface: loaded })
    expect(w.find('[data-slot="no-deposit-handler"]').exists()).toBe(false)
    expect(w.find('[data-slot="manage-deposit"] #m-amount').exists()).toBe(true)
  })

  it('says there is nothing to manage when no action applies', async () => {
    await connectWallet()
    const w = await render({ features: { ...features, deposits: false, storageQuota: false, ownershipTransfer: false, upgrade: false } })
    expect(slots(w)).toEqual([])
    expect(w.text()).toContain('Nothing to manage')
  })

  it('shows the owner note and no empty state while the owner is unchecked and no other action applies', async () => {
    await connectWallet()
    const w = await render({
      check: { proofs: 3, rootChecked: false, pathsChecked: true },
      features: { ...features, deposits: false, storageQuota: false },
    })
    expect(w.find('[data-slot="owner-unchecked"]').exists()).toBe(true)
    expect(w.text()).not.toContain('Nothing to manage')
  })

  it('asks for a wallet when none is connected', async () => {
    const w = await render()
    expect(w.text()).toContain('Connect a wallet')
  })

  it('says why a typed address cannot be the new owner, and offers the transfer only for one that can', async () => {
    await connectWallet()
    const w = await render()
    const transfer = () => w.findAll('button').find((b) => b.text() === 'Transfer ownership')!
    const problem = () => w.find('[data-slot="owner-problem"]')
    expect(problem().exists()).toBe(false)
    expect(transfer().attributes('disabled')).toBeDefined()
    // The zero address would give the contract up without the confirmation Renounce asks for.
    for (const [text, message] of [['z1wrong', 'Enter a valid Zenon address'], ['z1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsggv2f', 'no owner']]) {
      await w.find('#m-owner').setValue(text)
      expect(problem().text()).toContain(message)
      expect(w.find('#m-owner').attributes('aria-invalid')).toBe('true')
      expect(transfer().attributes('disabled')).toBeDefined()
    }
    await w.find('#m-owner').setValue(' z1qqjnwjjpnue8xmmpanz6csze6tcmtzzdtfsww7 ')
    expect(problem().exists()).toBe(false)
    expect(transfer().attributes('disabled')).toBeUndefined()
  })

  it('keeps renounce disabled until the user confirms it is permanent', async () => {
    await connectWallet()
    const w = await render()
    const renounce = () => w.findAll('button').find((b) => b.text() === 'Renounce ownership')
    expect(renounce()?.attributes('disabled')).toBeDefined()
    await w.find('#m-renounce').trigger('click')
    await flushPromises()
    expect(renounce()?.attributes('disabled')).toBeUndefined()
  })

  it('links the upgrade to the deploy flow with the contract id and its domain', async () => {
    await connectWallet()
    const w = await render({ domainId: 2 })
    expect(w.find('[data-slot="manage-upgrade"] a').attributes('href')).toBe(`/deploy?upgrade=${CONTRACT_ID}&domain=2`)
  })
})
