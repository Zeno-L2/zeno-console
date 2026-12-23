import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { h, shallowRef } from 'vue'
import { TooltipProvider } from 'nom-ui-vue'
import { Hash, SettlementTimeChallenge, settlement } from 'znn-typescript-sdk'
import { SettlementService, useNetwork, useSettings, useSettlement } from '@/core'
import { NETWORK_RULES } from '@/config'
import { actionFor, hashOf } from '@/core/admin-actions'
import type { AdminAction } from '@/core/admin-actions'
import type { AdminService } from '@/core/admin-service'
import { setAdminService, useAdmin } from '@/core/composables/useAdmin'
import { DEVNET_ADMIN, DOMAIN_RUNTIME_CONFIG, connectWallet, disconnectWallet, setNodeChain } from '@/core/composables/call-test-helpers'
import { fakeZenonService, fixture } from '../../test/rpc-fixture'
import AdminActionForm from './AdminActionForm.vue'

// A form left mounted would keep filling the shared record cache.
enableAutoUnmount(afterEach)

const register = actionFor('RegisterDomain')
const domainConfig = actionFor('SetDomainConfig')
const prices = actionFor('SetPeripheryConfig')

/** Domain 1 of the devnet as the node returns it, after a change of its runtime config. */
const CONFIG = Buffer.from(settlement.encodeRuntimeConfig({ ...settlement.decodeRuntimeConfig(DOMAIN_RUNTIME_CONFIG), maxInputGas: 200_000_000n }))
const DOMAIN = {
  ...fixture.domainInfo,
  domainId: 1,
  genesisStateRoot: '00'.repeat(32),
  runtimeConfig: CONFIG.toString('base64'),
  execProfile: settlement.ExecProfile.ATTESTATION,
  profileConfig: '',
  proposerPolicy: settlement.ProposerPolicy.ROUND_ROBIN,
  finalityModel: settlement.FinalityModel.DELAY,
  withdrawalDelay: 30,
  runtimeUpgradeDelay: 60,
}
/** Another domain, with values of its own. */
const SECOND = { ...DOMAIN, domainId: 2, proposerPolicy: settlement.ProposerPolicy.SINGLE, withdrawalDelay: 45, runtimeUpgradeDelay: 90 }

/** What the node answers. A read waits for `hold` and fails with `down`. Other domains are not registered. */
const node: { domains: Record<number, unknown>; prices: unknown; hold: Promise<void> | null; down: boolean } = { domains: {}, prices: null, hold: null, down: false }
/** The recorded prices, with a fallback delay the devnet's rules take. */
const PRICES = { ...fixture.peripheryConfig, fallbackDelay: 15 }
const KNOWN = { domains: { 1: DOMAIN, 2: SECOND }, prices: PRICES, down: false }

/** Holds the node's answers until the returned function is called. */
function hold() {
  let release = () => {}
  node.hold = new Promise((resolve) => (release = resolve))
  return async () => {
    release()
    node.hold = null
    await flushPromises()
  }
}

const sends: Record<string, string>[] = []
/** When set, a send ends only once it resolves. */
let sendEnds: Promise<void> | null = null
/** The values this browser keeps of an earlier proposal. */
let saved: Record<string, string> | null = null

describe('AdminActionForm, from the stored values', () => {
  const s = useSettlement()

  beforeEach(async () => {
    Object.assign(node, KNOWN, { hold: null })
    sends.length = 0
    saved = null
    sendEnds = null
    const fake = fakeZenonService(1000, { 'embedded.settlement.getTimeChallengesInfo': { count: 0, list: [] } })
    const svc = new SettlementService(fake.service)
    /** A service that decodes `value` as the node's answer to `method`. */
    const answer = async (method: string, value: () => unknown) => {
      await node.hold
      if (node.down) throw new Error('node down')
      return new SettlementService(fakeZenonService(1000, { [`embedded.settlement.${method}`]: value() }).service)
    }
    vi.spyOn(svc, 'getDomain').mockImplementation(async (id) => (await answer('getDomainInfo', () => node.domains[id] ?? null)).getDomain(id))
    vi.spyOn(svc, 'getPeripheryConfig').mockImplementation(async () => (await answer('getPeripheryConfig', () => node.prices)).getPeripheryConfig())
    vi.spyOn(SettlementService, 'getInstance').mockReturnValue(svc)
    setAdminService({
      parse: (a: AdminAction, t: Record<string, string>) => {
        const params = a.parse(t, NETWORK_RULES[69])
        return { params, hashed: hashOf(a, params) }
      },
      send: async (_a: AdminAction, t: Record<string, string>) => {
        sends.push(t)
        await sendEnds
        return 'cd'.repeat(32)
      },
      saved: async () => (saved ? { method: shown.value.method, texts: saved, hash: '', sendHash: '', sentAt: 1 } : null),
    } as unknown as AdminService)
    await setNodeChain(69)
    await connectWallet(DEVNET_ADMIN)
    s.challenges.value = []
    s.frontierHeight.value = 1000
    useAdmin().records.value = new Map()
  })
  afterEach(async () => {
    setAdminService(null)
    await useSettings().reset()
    await disconnectWallet()
    await setNodeChain(null)
    vi.restoreAllMocks()
  })

  const shown = shallowRef<AdminAction>(register)
  async function render(action: AdminAction) {
    shown.value = action
    const w = mount({ render: () => h(TooltipProvider, null, () => h(AdminActionForm, { action: shown.value })) })
    await flushPromises()
    return w
  }
  type Wrapper = Awaited<ReturnType<typeof render>>
  const type = async (w: Wrapper, values: Record<string, string>) => {
    for (const [key, value] of Object.entries(values)) await w.find(`#a-${key}`).setValue(value)
    await flushPromises()
  }
  const shows = (w: Wrapper) => Object.fromEntries(shown.value.fields.map((f) => [f.key, (w.find(`#a-${f.key}`).element as HTMLInputElement).value]))
  const part = (w: Wrapper) => w.find('[data-slot="admin-stored"]')
  const fillIn = async (w: Wrapper) => {
    await part(w).find('button').trigger('click')
    await flushPromises()
  }
  const defaults = (action: AdminAction) => Object.fromEntries(action.fields.map((f) => [f.key, f.default ?? '']))

  it('pauses a registered domain with nothing typed but its id and the status', async () => {
    const w = await render(register)
    await type(w, { domainId: '1' })
    await fillIn(w)
    expect(shows(w)).toMatchObject({ runtimeConfig: CONFIG.toString('hex'), proposerPolicy: '3', withdrawalDelay: '30', runtimeUpgradeDelay: '60', status: '0' })
    expect(w.text()).toContain('already has this runtime config and status')
    expect(w.find('[data-slot="admin-unchanged"]').exists()).toBe(false)

    await type(w, { status: '1' })
    expect(w.text()).toContain('This send pauses the domain at once')
    expect(w.text()).not.toContain('The runtime config does')
    const send = w.findAll('button').find((b) => b.text() === 'Change the status')!
    expect(send.attributes('disabled')).toBeUndefined()
    await send.trigger('click')
    await flushPromises()
    expect(sends).toEqual([{ ...shows(w), status: '1' }])
  })

  it.each([
    ["the domain's delays", domainConfig, { domainId: '1' }, { domainId: '1', withdrawalDelay: '30', runtimeUpgradeDelay: '60' }],
    ["the network's prices", prices, {}, { znnPerByteOfPayload: '100', znnPerByteOfState: '200', fallbackDelay: '15' }],
  ])('fills in %s', async (_, action, typed, filled) => {
    const w = await render(action)
    await type(w, typed)
    await fillIn(w)
    expect(shows(w)).toEqual(filled)
  })

  it('keeps what was typed before, and fills in the rest', async () => {
    const w = await render(domainConfig)
    await type(w, { domainId: '1', withdrawalDelay: '40' })
    await fillIn(w)
    expect(shows(w)).toEqual({ domainId: '1', withdrawalDelay: '40', runtimeUpgradeDelay: '60' })
    // An emptied field is not one the administrator wants to keep.
    await type(w, { withdrawalDelay: '' })
    await fillIn(w)
    expect(shows(w)).toEqual({ domainId: '1', withdrawalDelay: '30', runtimeUpgradeDelay: '60' })
  })

  it('replaces what it filled in for another domain', async () => {
    const w = await render(domainConfig)
    await type(w, { domainId: '1' })
    await fillIn(w)
    await type(w, { domainId: '2' })
    await fillIn(w)
    expect(shows(w)).toEqual({ domainId: '2', withdrawalDelay: '45', runtimeUpgradeDelay: '90' })
  })

  it('takes nothing for typed that was typed into the form of another change', async () => {
    const w = await render(domainConfig)
    await type(w, { domainId: '1', withdrawalDelay: '30' })
    shown.value = register
    await flushPromises()
    await type(w, { domainId: '1' })
    await fillIn(w)
    await type(w, { domainId: '2' })
    await fillIn(w)
    expect(shows(w)).toMatchObject({ withdrawalDelay: '45', runtimeUpgradeDelay: '90' })
  })

  it('leaves saved values that were loaded while it read', async () => {
    saved = { domainId: '1', withdrawalDelay: '40', runtimeUpgradeDelay: '80' }
    const w = await render(domainConfig)
    await type(w, { domainId: '1', withdrawalDelay: '35', runtimeUpgradeDelay: '70' })
    const release = hold()
    await fillIn(w)
    await w.findAll('button').find((b) => b.text() === 'Load saved values')!.trigger('click')
    await flushPromises()
    expect(shows(w)).toEqual(saved)
    await release()
    expect(shows(w)).toEqual(saved)
    // Asked again, it replaces them: they were not typed.
    await fillIn(w)
    expect(shows(w)).toEqual({ domainId: '1', withdrawalDelay: '30', runtimeUpgradeDelay: '60' })
  })

  it.each([
    ["the domain's delays", domainConfig, { domainId: '1' }, 'withdrawalDelay', '30', '40'],
    ["the network's prices", prices, {}, 'fallbackDelay', '15', '14'],
  ])('offers no send of %s as they are', async (_, action, typed, key, now, other) => {
    const propose = (w: Wrapper) => w.findAll('button').find((b) => /Propose|Replace/.test(b.text()))!
    const w = await render(action)
    await type(w, typed)
    await fillIn(w)
    expect(w.find('[data-slot="admin-unchanged"]').text()).toContain('a send would change nothing')
    expect(w.text()).not.toContain('The send succeeds with no visible change')
    expect(propose(w).attributes('disabled')).toBeDefined()

    await type(w, { [key]: other })
    expect(w.find('[data-slot="admin-unchanged"]').exists()).toBe(false)
    expect(propose(w).attributes('disabled')).toBeUndefined()
    await type(w, { [key]: now })
    expect(propose(w).attributes('disabled')).toBeDefined()

    // The same values replace a pending proposal, which is the way to stop it.
    const hashed = hashOf(action, action.parse(shows(w), NETWORK_RULES[69]))
    s.challenges.value = [new SettlementTimeChallenge(hashed.key, Hash.parse('ef'.repeat(32)), 990, 1096, 9736, false)]
    await flushPromises()
    expect(w.find('[data-slot="admin-unchanged"]').exists()).toBe(false)
    expect(propose(w).text()).toBe('Replace the pending proposal')
    expect(propose(w).attributes('disabled')).toBeUndefined()
  })

  it('takes nothing for stored after a send that can have changed it', async () => {
    const w = await render(prices)
    const propose = () => w.findAll('button').find((b) => b.text() === 'Propose')!
    await fillIn(w)
    await type(w, { fallbackDelay: '14' })
    await propose().trigger('click')
    await flushPromises()
    await type(w, { fallbackDelay: '15' })
    expect(propose().attributes('disabled')).toBeUndefined()
  })

  it('keeps what is typed while the values are read', async () => {
    const w = await render(register)
    await type(w, { domainId: '1' })
    const release = hold()
    await fillIn(w)
    expect(part(w).find('button').attributes('disabled')).toBeDefined()
    await type(w, { status: '1' })
    await release()
    expect(shows(w)).toMatchObject({ status: '1', proposerPolicy: '3', withdrawalDelay: '30' })
    expect(part(w).find('button').attributes('disabled')).toBeUndefined()
  })

  it('drops the values of a domain that is no longer the typed one, and reads the typed one meanwhile', async () => {
    const w = await render(register)
    await type(w, { domainId: '1' })
    const release = hold()
    await fillIn(w)
    await type(w, { domainId: '2' })
    // The read for domain 1 does not hold up the one for domain 2.
    expect(part(w).find('button').attributes('disabled')).toBeUndefined()
    await release()
    expect(shows(w)).toEqual({ ...defaults(register), domainId: '2' })
    await fillIn(w)
    expect(shows(w)).toMatchObject({ domainId: '2', withdrawalDelay: '45' })
  })

  it('shows no reason for a domain that is no longer the typed one', async () => {
    const w = await render(register)
    await type(w, { domainId: '1' })
    const release = hold()
    await fillIn(w)
    await type(w, { domainId: '2' })
    node.down = true
    await release()
    expect(part(w).find('[role="alert"]').exists()).toBe(false)
  })

  it('waits for the read of the typed domain, not for one before it', async () => {
    const w = await render(register)
    await type(w, { domainId: '1' })
    const first = hold()
    await fillIn(w)
    await type(w, { domainId: '2' })
    const second = hold()
    await fillIn(w)
    await first()
    expect(part(w).find('button').attributes('disabled')).toBeDefined()
    expect(shows(w)).toEqual({ ...defaults(register), domainId: '2' })
    await second()
    expect(part(w).find('button').attributes('disabled')).toBeUndefined()
    expect(shows(w)).toMatchObject({ domainId: '2', withdrawalDelay: '45' })
  })

  it('fills in nothing while a send runs', async () => {
    let end = () => {}
    sendEnds = new Promise((resolve) => (end = resolve))
    const w = await render(prices)
    await type(w, { znnPerByteOfPayload: '7', znnPerByteOfState: '8', fallbackDelay: '9' })
    await w.findAll('button').find((b) => b.text() === 'Propose')!.trigger('click')
    await flushPromises()
    expect(part(w).find('button').attributes('disabled')).toBeDefined()
    end()
    await flushPromises()
    expect(part(w).find('button').attributes('disabled')).toBeUndefined()
  })

  it('drops the values of a change that is no longer the chosen one', async () => {
    const w = await render(domainConfig)
    await type(w, { domainId: '1' })
    const release = hold()
    await fillIn(w)
    shown.value = register
    await flushPromises()
    await type(w, { domainId: '1' })
    await release()
    expect(shows(w)).toEqual({ ...defaults(register), domainId: '1' })
  })

  it.each([
    ['a domain', register, { domainId: '1' }],
    ['the network', prices, {}],
  ])('drops the values of %s read from another node', async (_, action, typed) => {
    const { currentNode } = useNetwork()
    const before = currentNode.value
    const w = await render(action)
    await type(w, typed)
    const release = hold()
    await fillIn(w)
    currentNode.value = 'ws://other'
    await release()
    expect(shows(w)).toEqual({ ...defaults(action), ...typed })
    expect(part(w).find('[role="alert"]').exists()).toBe(false)
    expect(part(w).find('button').attributes('disabled')).toBeUndefined()
    currentNode.value = before
  })

  it.each([
    ['a domain', register, { domainId: '7' }],
    ['the network', prices, {}],
  ])('forgets why it had nothing for %s once another node is chosen', async (_, action, typed) => {
    const { currentNode } = useNetwork()
    const before = currentNode.value
    node.prices = null
    const w = await render(action)
    await type(w, typed)
    await fillIn(w)
    expect(part(w).find('[role="alert"]').exists()).toBe(true)
    currentNode.value = 'ws://other'
    await flushPromises()
    expect(part(w).find('[role="alert"]').exists()).toBe(false)
    currentNode.value = before
  })

  it('drops the values when a send begins before they are read', async () => {
    const w = await render(prices)
    const typed = { znnPerByteOfPayload: '7', znnPerByteOfState: '8', fallbackDelay: '9' }
    await type(w, typed)
    const release = hold()
    await fillIn(w)
    await w.findAll('button').find((b) => b.text() === 'Propose')!.trigger('click')
    await release()
    expect(sends).toEqual([typed])
    expect(shows(w)).toEqual(typed)
  })

  it.each([
    ['a domain that is not registered', register, { domainId: '1' }, { domains: {} }, 'Domain 1 is not registered'],
    ['a domain it cannot read', register, { domainId: '1' }, { down: true }, 'could not read domain 1'],
    ['prices that were never set', prices, {}, { prices: null }, 'Settlement has no such values yet'],
    ['prices it cannot read', prices, {}, { down: true }, 'could not read the values'],
  ])('says why there is nothing to fill in for %s', async (_, action, typed, answers, text) => {
    const w = await render(action)
    await type(w, typed)
    const before = shows(w)
    Object.assign(node, answers)
    await fillIn(w)
    expect(part(w).find('[role="alert"]').text()).toContain(text)
    expect(shows(w)).toEqual(before)

    Object.assign(node, KNOWN)
    await fillIn(w)
    expect(part(w).find('[role="alert"]').exists()).toBe(false)
    expect(shows(w)).not.toEqual(before)
  })

  it('forgets the reason once another domain is typed', async () => {
    const w = await render(register)
    await type(w, { domainId: '7' })
    await fillIn(w)
    expect(part(w).find('[role="alert"]').text()).toContain('Domain 7 is not registered')
    await type(w, { domainId: '1' })
    expect(part(w).find('[role="alert"]').exists()).toBe(false)
  })

  it('waits for a domain id, and offers nothing for a change of one value', async () => {
    const w = await render(register)
    expect(part(w).find('button').attributes('disabled')).toBeDefined()
    expect(part(w).text()).toContain('Type the domain id first')
    await type(w, { domainId: '0' })
    expect(part(w).find('button').attributes('disabled')).toBeDefined()
    await type(w, { domainId: '1' })
    expect(part(w).find('button').attributes('disabled')).toBeUndefined()
    shown.value = actionFor('SetAssetConfig')
    await flushPromises()
    expect(part(w).exists()).toBe(false)
  })
})
