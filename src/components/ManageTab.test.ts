import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { h, reactive } from 'vue'
import { TooltipProvider } from 'nom-ui-vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { AccountService } from '@/core/account-service'
import { SettlementService } from '@/core/settlement-service'
import { ADDRESS, CONTRACT_ID, connectWallet, disconnectWallet } from '@/core/composables/call-test-helpers'
import ManageTab from './ManageTab.vue'

const features = { upgrade: true, ownershipTransfer: true, storageQuota: true, payableCalls: true, deposits: true, nativeAddresses: false }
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

  it('keeps renounce disabled until the user confirms it is permanent', async () => {
    await connectWallet()
    const w = await render()
    const renounce = () => w.findAll('button').find((b) => b.text() === 'Renounce ownership')
    expect(renounce()?.attributes('disabled')).toBeDefined()
    await w.find('#m-renounce').trigger('click')
    await flushPromises()
    expect(renounce()?.attributes('disabled')).toBeUndefined()
  })

  const button = (w: ReturnType<typeof mount>, label: string) => w.findAll('button').find((b) => b.text() === label)!
  const card = (w: ReturnType<typeof mount>, name: string) => w.find(`[data-slot="manage-${name}"]`)

  it('keeps Deposit and Buy storage off until their fields are filled', async () => {
    vi.spyOn(SettlementService, 'getInstance').mockReturnValue({ getPeripheryConfig: async () => null } as never)
    await connectWallet()
    const w = await render()
    const off = (label: string) => button(w, label).attributes('disabled') !== undefined
    expect([off('Deposit'), off('Buy storage')]).toEqual([true, true])
    await w.find('#m-amount').setValue('2')
    await w.find('#m-bytes').setValue('64')
    expect([off('Deposit'), off('Buy storage')]).toEqual([false, false])
    await w.find('#m-plasma').setValue('')
    await w.find('#m-bytes').setValue('6x')
    expect([off('Deposit'), off('Buy storage')]).toEqual([true, true])
  })

  it('shows what became of a send in the card of its button', async () => {
    vi.spyOn(SettlementService, 'getInstance').mockReturnValue({ getPeripheryConfig: async () => ({ znnPerByteOfState: 200n }) } as never)
    vi.spyOn(AccountService.prototype, 'getTokenDecimals').mockResolvedValue(null)
    await connectWallet()
    const w = await render()
    await w.find('#m-bytes').setValue('64')
    await button(w, 'Buy storage').trigger('click')
    await vi.waitFor(() => expect(card(w, 'storage').find('[data-slot="manage-sent"] a').attributes('href')).toMatch(/^\/tx\/[0-9a-f]{64}$/))
    expect(w.findAll('[data-slot="manage-sent"]')).toHaveLength(1)

    await w.find('#m-amount').setValue('2')
    await button(w, 'Deposit').trigger('click')
    await vi.waitFor(() => expect(card(w, 'deposit').find('[role="alert"]').text()).toBe('The token does not exist.'))
    expect(w.findAll('[role="alert"]')).toHaveLength(1)
    expect(w.find('[data-slot="manage-sent"]').exists()).toBe(false)
  })

  it('keeps the link of an ownership transfer after its card is gone', async () => {
    await connectWallet()
    const props = reactive<Record<string, unknown>>({ view })
    const w = await render(props)
    await w.find('#m-owner').setValue('z1qqjnwjjpnue8xmmpanz6csze6tcmtzzdtfsww7')
    await button(w, 'Transfer ownership').trigger('click')
    await vi.waitFor(() => expect(card(w, 'ownership').find('[data-slot="manage-sent"]').exists()).toBe(true))
    expect(w.findAll('[data-slot="manage-sent"]')).toHaveLength(1)
    props.view = { ...view, owner: 'z1qqjnwjjpnue8xmmpanz6csze6tcmtzzdtfsww7' }
    await flushPromises()
    expect(card(w, 'ownership').exists()).toBe(false)
    expect(w.findAll('[data-slot="manage-sent"]')).toHaveLength(1)
  })

  it('links the upgrade to the deploy flow with the contract id and its domain', async () => {
    await connectWallet()
    const w = await render({ domainId: 2 })
    expect(w.find('[data-slot="manage-upgrade"] a').attributes('href')).toBe(`/deploy?upgrade=${CONTRACT_ID}&domain=2`)
  })
})
