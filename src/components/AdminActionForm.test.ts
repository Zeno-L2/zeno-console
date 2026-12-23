import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { h, shallowRef } from 'vue'
import { TooltipProvider } from 'nom-ui-vue'
import { Hash, SettlementTimeChallenge, settlement } from 'znn-typescript-sdk'
import { SettlementService, useNetwork, useSettings, useSettlement } from '@/core'
import { fakeZenonService } from '../../test/rpc-fixture'
import { DEVNET_ADMIN, connectWallet, disconnectWallet, setNodeChain } from '@/core/composables/call-test-helpers'
import { NETWORK_RULES } from '@/config'
import { actionFor, hashOf } from '@/core/admin-actions'
import { setAdminService, useAdmin } from '@/core/composables/useAdmin'
import { AdminSendError } from '@/core/admin-service'
import type { AdminService } from '@/core/admin-service'
import AdminActionForm from './AdminActionForm.vue'

// A form left mounted would keep filling the shared record cache.
enableAutoUnmount(afterEach)

const action = actionFor('SetPeripheryConfig')
const texts = { znnPerByteOfPayload: '100', znnPerByteOfState: '200', fallbackDelay: '10' }
const hashed = hashOf(action, action.parse(texts, NETWORK_RULES[69]))

const challenge = (hash: string, due: number) => new SettlementTimeChallenge(hashed.key, Hash.parse(hash), due - 100, due, due + 1000, false)

/** The administrator address each fake send received. */
const admins: string[] = []

/** The hashes the form emitted with `sent`. */
const emitted: string[] = []

/** The service of the last fakeService() call. */
let fakeAdminService: AdminService

function fakeService(saved: Record<string, string> | null = null, refusal: Error | null = null) {
  const sends: Record<string, string>[] = []
  admins.length = 0
  const service = {
    parse: (a: typeof action, t: Record<string, string>) => {
      const params = a.parse(t as never, NETWORK_RULES[69])
      return { params, hashed: hashOf(a, params) }
    },
    send: async (_a: unknown, t: Record<string, string>, rules: { administrator: string }) => {
      sends.push(t)
      admins.push(rules.administrator)
      if (refusal) throw refusal
      return 'cd'.repeat(32)
    },
    saved: async () => (saved ? { method: action.method, texts: saved, hash: '', sendHash: '', sentAt: 1 } : null),
  } as unknown as AdminService
  fakeAdminService = service
  setAdminService(service)
  return sends
}

async function render(shown: typeof action = action) {
  const wrapper = mount({ render: () => h(TooltipProvider, null, () => h(AdminActionForm, { action: shown, onSent: (hash: string) => emitted.push(hash) })) })
  await flushPromises()
  return wrapper
}

const fill = async (w: ReturnType<typeof mount>, values: Record<string, string>) => {
  for (const [key, value] of Object.entries(values)) await w.find(`#a-${key}`).setValue(value)
  await flushPromises()
}

const submit = (w: ReturnType<typeof mount>) => w.findAll('button').find((b) => /Propose|Execute|Replace|Waiting/.test(b.text()))!

describe('AdminActionForm', () => {
  const s = useSettlement()

  beforeEach(async () => {
    vi.spyOn(SettlementService, 'getInstance').mockReturnValue(new SettlementService(fakeZenonService(1000).service))
    await setNodeChain(69)
    await connectWallet(DEVNET_ADMIN)
    s.challenges.value = []
    s.frontierHeight.value = 1000
    useAdmin().records.value = new Map()
    // The click-time overview read keeps the challenges the test set.
    const svc = new SettlementService(fakeZenonService(1000).service)
    vi.spyOn(svc, 'getTimeChallenges').mockImplementation(async () => ({ list: s.challenges.value }) as never)
    vi.spyOn(svc, 'getFrontierHeight').mockImplementation(async () => s.frontierHeight.value)
    vi.spyOn(SettlementService, 'getInstance').mockReturnValue(svc)
  })
  afterEach(async () => {
    setAdminService(null)
    await useSettings().reset()
    await disconnectWallet()
    await setNodeChain(null)
    vi.restoreAllMocks()
  })

  it('shows what the values parsed to and proposes when nothing is pending', async () => {
    const sends = fakeService()
    const w = await render()
    await fill(w, texts)
    expect(w.find('[data-slot="admin-state"]').text()).toContain('Nothing pending')
    expect(w.text()).toContain('The send succeeds with no visible change')
    expect(submit(w).text()).toBe('Propose')
    await submit(w).trigger('click')
    await flushPromises()
    expect(sends).toEqual([texts])
  })

  it('claims nothing and sends nothing before the pending changes have been read', async () => {
    const sends = fakeService()
    s.frontierHeight.value = 0
    const w = await render()
    expect(w.find('[data-slot="admin-unread"]').exists()).toBe(false)
    await fill(w, texts)
    expect(w.find('[data-slot="admin-unread"]').text()).toContain('has not read yet which changes are pending')
    expect(w.find('[data-slot="admin-state"]').exists()).toBe(false)
    expect(submit(w).attributes('disabled')).toBeDefined()

    s.frontierHeight.value = 1000
    await flushPromises()
    expect(w.find('[data-slot="admin-unread"]').exists()).toBe(false)
    expect(w.find('[data-slot="admin-state"]').text()).toContain('Nothing pending')
    expect(submit(w).attributes('disabled')).toBeUndefined()
    expect(sends).toEqual([])
  })

  describe('once a send is accepted', () => {
    const doneText = (w: Awaited<ReturnType<typeof render>>) => {
      const done = w.find('[data-slot="admin-done"]')
      return done.exists() ? done.text() : null
    }
    /** A service whose send ends when the test says, with what the chain holds by then. */
    function held() {
      let end: (after: () => void) => void = () => undefined
      const sends = fakeService()
      const service = { ...fakeAdminService, send: () => new Promise<string>((resolve) => (end = (after) => (after(), resolve('cd'.repeat(32))))) }
      setAdminService(service as unknown as AdminService)
      return { sends, end: async (after: () => void) => (end(after), flushPromises()) }
    }

    it('says that the change is applied, not what a next send would do, also while the send runs', async () => {
      s.challenges.value = [challenge(hashed.hash, 900)]
      const { end } = held()
      const w = await render()
      await fill(w, texts)
      await submit(w).trigger('click')
      await flushPromises()
      // The chain shows the change before the console has the send's receive block.
      s.challenges.value = []
      await flushPromises()
      expect(submit(w).text()).toBe('Waiting for wallet and Settlement')
      expect(w.text()).toContain('Ready to execute')
      expect(w.text()).not.toContain('The send succeeds with no visible change')

      await end(() => undefined)
      expect(doneText(w)).toBe('Settlement applied the change.')
      expect(w.find('[data-slot="admin-state"]').exists()).toBe(false)
      await fill(w, { fallbackDelay: '11' })
      expect(doneText(w)).toBeNull()
      expect(w.text()).toContain('The send succeeds with no visible change')
    })

    it('claims nothing for a proposal that lapsed at the last moment and is pending anew', async () => {
      s.challenges.value = [challenge(hashed.hash, 900)]
      const { end } = held()
      const w = await render()
      await fill(w, texts)
      await submit(w).trigger('click')
      await flushPromises()
      await end(() => (s.challenges.value = [challenge(hashed.hash, 1100)]))
      expect(doneText(w)).toBeNull()
      expect(w.find('[data-slot="admin-state"]').text()).toContain('Pending, 100 momentums to go')
    })

    it('claims nothing for values typed while the send ran, for a new proposal, or for a refused send', async () => {
      s.challenges.value = [challenge(hashed.hash, 900)]
      const { end } = held()
      const w = await render()
      await fill(w, texts)
      await submit(w).trigger('click')
      await flushPromises()
      await fill(w, { fallbackDelay: '11' })
      await end(() => (s.challenges.value = []))
      expect(doneText(w)).toBeNull()

      fakeService()
      await submit(w).trigger('click')
      await flushPromises()
      expect(useAdmin().lastHash.value).toBe('cd'.repeat(32))
      expect(doneText(w)).toBeNull()

      s.challenges.value = [challenge(hashed.hash, 900)]
      fakeService(null, new AdminSendError('Settlement refused this send.', 'cd'.repeat(32), true))
      await fill(w, texts)
      await submit(w).trigger('click')
      await flushPromises()
      s.challenges.value = []
      await flushPromises()
      expect(doneText(w)).toBeNull()
      expect(w.text()).toContain('Settlement refused this send.')
    })

    it('speaks of the change chosen while the send of another one runs', async () => {
      s.challenges.value = [challenge(hashed.hash, 900)]
      const { end } = held()
      const shown = shallowRef(action)
      const w = mount({ render: () => h(TooltipProvider, null, () => h(AdminActionForm, { action: shown.value })) })
      await fill(w, texts)
      await submit(w).trigger('click')
      await flushPromises()
      expect(w.text()).toContain('Ready to execute')
      shown.value = actionFor('SetDomainConfig')
      await flushPromises()
      expect(w.text()).not.toContain('Ready to execute')
      expect(submit(w).text()).toBe('Propose')
      expect(submit(w).attributes('disabled')).toBeDefined()
      await end(() => (s.challenges.value = []))
      expect(doneText(w)).toBeNull()
    })

    it('shows the error of a send only in the form of its change, also when the form is opened again', async () => {
      fakeService(null, new AdminSendError('Settlement refused this send.', 'cd'.repeat(32), true))
      const shown = shallowRef(action)
      const open = () => mount({ render: () => h(TooltipProvider, null, () => h(AdminActionForm, { action: shown.value })) })
      const w = open()
      await fill(w, texts)
      await submit(w).trigger('click')
      await flushPromises()
      expect(w.text()).toContain('Settlement refused this send.')
      shown.value = actionFor('SetAssetConfig')
      await flushPromises()
      expect(w.text()).not.toContain('Settlement refused this send.')
      w.unmount()

      const admin = useAdmin()
      expect(open().text()).not.toContain('Settlement refused this send.')
      shown.value = action
      expect(open().text()).toContain('Settlement refused this send.')
      expect([admin.lastHash.value, admin.lastRefused.value, admin.lastSender.value]).toEqual(['cd'.repeat(32), true, action.method])
    })
  })

  it('emits sent for a confirmed send and not for a refused one', async () => {
    fakeService()
    emitted.length = 0
    const ok = await render()
    await fill(ok, texts)
    await submit(ok).trigger('click')
    await flushPromises()
    expect(emitted).toEqual(['cd'.repeat(32)])

    fakeService(null, new AdminSendError('Settlement refused this send.', 'cd'.repeat(32)))
    emitted.length = 0
    const refused = await render()
    await fill(refused, texts)
    await submit(refused).trigger('click')
    await flushPromises()
    expect(emitted).toEqual([])
  })

  it('shows the refusal and keeps the send hash when the wallet signed with another address', async () => {
    const hash = 'cd'.repeat(32)
    fakeService(null, new AdminSendError('The wallet signed this send with z1qother.', hash))
    const w = await render()
    await fill(w, texts)
    await submit(w).trigger('click')
    await flushPromises()
    expect(w.text()).toContain('The wallet signed this send with z1qother.')
    expect(useAdmin().lastHash.value).toBe(hash)
    expect(admins).toEqual([DEVNET_ADMIN])
  })

  it('blocks Execute before the due height and shows the momentums left', async () => {
    const sends = fakeService()
    s.challenges.value = [challenge(hashed.hash, 1800)]
    const w = await render()
    await fill(w, texts)
    expect(w.find('[data-slot="admin-state"]').text()).toContain('Pending, 800 momentums to go')
    expect(submit(w).attributes('disabled')).toBeDefined()
    await submit(w).trigger('click')
    expect(sends).toEqual([])
  })

  it('enables Execute once the due height passes and the values hash to the pending proposal', async () => {
    const sends = fakeService()
    s.challenges.value = [challenge(hashed.hash, 1800)]
    s.frontierHeight.value = 1800
    const w = await render()
    await fill(w, texts)
    expect(w.find('[data-slot="admin-state"]').text()).toContain('Ready to execute')
    expect(submit(w).text()).toBe('Execute')
    expect(submit(w).attributes('disabled')).toBeUndefined()
    await submit(w).trigger('click')
    await flushPromises()
    expect(sends).toEqual([texts])
  })

  it('warns that different values replace the pending proposal', async () => {
    fakeService()
    s.challenges.value = [challenge('ef'.repeat(32), 1800)]
    s.frontierHeight.value = 5000
    const w = await render()
    await fill(w, texts)
    expect(w.find('[data-slot="admin-state"]').text()).toContain('A different proposal is pending')
    expect(w.text()).toContain('restarts the challenge')
    expect(submit(w).text()).toBe('Replace the pending proposal')
  })

  it('does not enable Execute for different values even when the pending proposal is due', async () => {
    const sends = fakeService()
    s.challenges.value = [challenge(hashed.hash, 1800)]
    s.frontierHeight.value = 1800
    const w = await render()
    await fill(w, { znnPerByteOfPayload: '100', znnPerByteOfState: '201', fallbackDelay: '10' })
    expect(submit(w).text()).toBe('Replace the pending proposal')
    expect(w.text()).not.toContain('Ready to execute')
    expect(sends).toEqual([])
  })

  it('explains an invalid value and keeps the button disabled', async () => {
    fakeService()
    const w = await render()
    await fill(w, { znnPerByteOfPayload: 'x', znnPerByteOfState: '1' })
    expect(w.find('[data-slot="admin-problem"]').text()).toContain('whole number')
    expect(submit(w).attributes('disabled')).toBeDefined()
  })

  it('explains a runtime config the rules refuse and keeps the button disabled', async () => {
    fakeService()
    const registerDomain = actionFor('RegisterDomain')
    const config = settlement.decodeRuntimeConfig(Uint8Array.from(Buffer.from(registerDomain.fields.find((f) => f.key === 'runtimeConfig')!.default!, 'hex')))
    const runtimeConfig = Buffer.from(settlement.encodeRuntimeConfig({ ...config, maxReturnData: 40000 })).toString('hex')
    const w = await render(registerDomain)
    await fill(w, { domainId: '3', genesisStateRoot: '00'.repeat(32), withdrawalDelay: '100800', runtimeUpgradeDelay: '110000', runtimeConfig })
    expect(w.find('[data-slot="admin-problem"]').text()).toContain('maxReturnData 40000 is above maxExecutionResult 32768')
    expect(submit(w).attributes('disabled')).toBeDefined()
  })

  it('loads the values saved for the same key', async () => {
    fakeService(texts)
    const w = await render()
    await fill(w, { znnPerByteOfPayload: '1', znnPerByteOfState: '2', fallbackDelay: '11' })
    await w.findAll('button').find((b) => b.text() === 'Load saved values')?.trigger('click')
    await flushPromises()
    expect((w.find('#a-znnPerByteOfPayload').element as HTMLInputElement).value).toBe('100')
    expect((w.find('#a-znnPerByteOfState').element as HTMLInputElement).value).toBe('200')
  })

  it('refuses to send for an address that is not the administrator', async () => {
    const sends = fakeService()
    await disconnectWallet()
    const stub = await connectWallet('z1qqjnwjjpnue8xmmpanz6csze6tcmtzzdtfsww7')
    const w = await render()
    await fill(w, texts)
    await submit(w).trigger('click')
    await flushPromises()
    expect(sends).toEqual([])
    expect(w.text()).toContain('Only the network administrator can send this.')
    expect(useAdmin().isAdmin.value).toBe(false)
    expect(stub.calls.some((c) => c.method === 'sendAccountBlock')).toBe(false)
  })

  it('refuses a pause for another account without a wallet call', async () => {
    fakeService()
    await disconnectWallet()
    const stub = await connectWallet('z1qqjnwjjpnue8xmmpanz6csze6tcmtzzdtfsww7')
    const admin = useAdmin()
    await admin.pause({ domainId: 1, isGlobal: false, scope: 2, active: true })
    expect(admin.error.value).toBe('Only the network administrator can send this.')
    expect(stub.calls.some((c) => c.method === 'sendAccountBlock')).toBe(false)
  })

  it('sends nothing on a chain whose administrator the console does not know', async () => {
    const sends = fakeService()
    await setNodeChain(7)
    const admin = useAdmin()
    await admin.send(action, texts)
    expect(sends).toEqual([])
    expect(admin.error.value).toContain('does not know Settlement\'s administrator on chain 7')
  })

  it('sends nothing when no chain is known, even for the account a stored setting names', async () => {
    const sends = fakeService()
    await setNodeChain(null)
    await useSettings().update({ adminAddress: DEVNET_ADMIN } as never)
    const admin = useAdmin()
    await admin.send(action, texts)
    await admin.pause({ domainId: 1, isGlobal: false, scope: 2, active: true })
    expect(sends).toEqual([])
    expect(admin.error.value).toContain('on chain unknown')
  })

  it('sends as the network administrator, not as an account a stored setting names', async () => {
    const sends = fakeService()
    await disconnectWallet()
    const other = 'z1qqjnwjjpnue8xmmpanz6csze6tcmtzzdtfsww7'
    await connectWallet(other)
    await useSettings().update({ adminAddress: other } as never)
    const admin = useAdmin()
    await admin.send(action, texts)
    expect(sends).toEqual([])
    expect(admin.error.value).toBe('Only the network administrator can send this.')
  })

  describe('RegisterDomain', () => {
    const register = actionFor('RegisterDomain')
    const rtexts = (over: Record<string, string> = {}) =>
      Object.assign(
        Object.fromEntries(register.fields.map((f) => [f.key, f.default ?? ''])),
        { domainId: '30', genesisStateRoot: 'ab'.repeat(32), withdrawalDelay: '100800', runtimeUpgradeDelay: '110000' },
        over
      )
    const paramsOf = (t: Record<string, string>) => register.parse(t, NETWORK_RULES[69]) as unknown as Record<string, number | bigint>
    /** A runtime config the domain stores, other than the form's default. */
    const STORED_CONFIG = Buffer.from(
      settlement.encodeRuntimeConfig({
        ...settlement.decodeRuntimeConfig(Uint8Array.from(Buffer.from(rtexts().runtimeConfig, 'hex'))),
        maxReturnData: 2048,
      })
    )
    const recordOf = (t: Record<string, string>, over: Record<string, number | bigint | Buffer> = {}) => {
      const p = paramsOf(t)
      return {
        runtimeConfig: STORED_CONFIG,
        runtimeKind: p.runtimeKind,
        genesisStateRoot: p.genesisStateRoot,
        proposerPolicy: p.proposerPolicy as number,
        finalityModel: p.finalityModel as number,
        status: p.status as number,
        withdrawalDelay: Number(p.withdrawalDelay),
        runtimeUpgradeDelay: Number(p.runtimeUpgradeDelay),
        ...over,
      }
    }
    const dueFor = (t: Record<string, string>) => {
      const h = hashOf(register, paramsOf(t))
      return new SettlementTimeChallenge(h.key, Hash.parse(h.hash), 1700, 1800, 2800, false)
    }

    /** A SettlementService whose getDomain reads `box.record`. */
    function nodeWith(box: {
      record: ReturnType<typeof recordOf> | null
      /** When set, the next reads wait for it. */
      hold?: Promise<void>
      /** When true, getDomain rejects. */
      failRead?: boolean
      /** When set, the overview read returns these challenges. */
      challenges?: SettlementTimeChallenge[]
      /** When true, the challenge list read rejects. */
      failOverview?: boolean
      /** What is stored for the domain before it. By default it is registered. */
      previous?: null
      /** When true, the read of the domain before it rejects. */
      failPrevious?: boolean
    }) {
      const svc = new SettlementService(fakeZenonService(1000).service)
      const reads: number[] = []
      vi.spyOn(svc, 'getDomain').mockImplementation(async (id: number) => {
        reads.push(id)
        await box.hold
        if (box.failRead || (box.failPrevious && id !== 30)) throw new Error('node down')
        return (id === 30 ? box.record : 'previous' in box ? box.previous : { domainId: id }) as never
      })
      // The overview read after a send keeps the due challenge in view.
      vi.spyOn(svc, 'getTimeChallenges').mockImplementation(async () => {
        if (box.failOverview) throw new Error('node down')
        return { list: box.challenges ?? s.challenges.value } as never
      })
      vi.spyOn(svc, 'getFrontierHeight').mockResolvedValue(1800)
      vi.spyOn(SettlementService, 'getInstance').mockReturnValue(svc)
      return reads
    }

    /** An admin service that parses for real and runs `onSend`. */
    function liveService(onSend: () => Promise<string>) {
      const sends: Record<string, string>[] = []
      setAdminService({
        parse: (a: typeof action, t: Record<string, string>, rules: never) => {
          const params = a.parse(t as never, rules)
          return { params, hashed: hashOf(a, params) }
        },
        send: async (_a: unknown, t: Record<string, string>) => {
          sends.push(t)
          return onSend()
        },
        pause: async () => 'cd'.repeat(32),
        saved: async () => null,
      } as unknown as AdminService)
      return sends
    }

    const due = { status: '1' }

    it('shows no ready badge, names the status and disables the button when the status differs', async () => {
      const t = rtexts(due)
      nodeWith({ record: recordOf(t, { status: 0 }) })
      liveService(async () => 'cd'.repeat(32))
      s.challenges.value = [dueFor(t)]
      s.frontierHeight.value = 1800
      const w = await render(register)
      await fill(w, t)
      expect(w.text()).not.toContain('Ready to execute')
      expect(w.find('[data-slot="admin-blocked"]').text()).toContain('Status 1 differs')
      expect(submit(w).attributes('disabled')).toBeDefined()
    })

    it('shows the ready badge with the last valid height when the record matches', async () => {
      const t = rtexts({ status: '0' })
      nodeWith({ record: recordOf(t) })
      liveService(async () => 'cd'.repeat(32))
      s.challenges.value = [dueFor(t)]
      s.frontierHeight.value = 1800
      const w = await render(register)
      await fill(w, t)
      await vi.waitFor(() => expect(w.text()).toContain('Ready to execute before height 2800'))
      expect(submit(w).text()).toBe('Execute')
      expect(submit(w).attributes('disabled')).toBeUndefined()
    })

    it('reads a domain absent from the overview once', async () => {
      const t = rtexts({ status: '0' })
      const reads = nodeWith({ record: recordOf(t) })
      liveService(async () => 'cd'.repeat(32))
      s.challenges.value = [dueFor(t)]
      s.frontierHeight.value = 1800
      const w = await render(register)
      await fill(w, t)
      await vi.waitFor(() => expect(w.text()).toContain('Ready to execute'))
      expect(reads).toEqual([30])
    })

    it('refuses a send of a blocked proposal without a wallet call', async () => {
      const t = rtexts(due)
      nodeWith({ record: recordOf(t, { status: 0 }) })
      const sends = liveService(async () => 'cd'.repeat(32))
      s.challenges.value = [dueFor(t)]
      s.frontierHeight.value = 1800
      const admin = useAdmin()
      await admin.send(register, t)
      expect(sends).toEqual([])
      expect(admin.error.value).toContain('Status 1 differs')
    })

    it('shows Ready to execute after a status-only send, with no remount', async () => {
      const t = rtexts(due)
      const box = { record: recordOf(t, { status: 0 }) as ReturnType<typeof recordOf> | null }
      const reads = nodeWith(box)
      const sends = liveService(async () => {
        box.record = recordOf(t)
        return 'cd'.repeat(32)
      })
      s.challenges.value = [dueFor(t)]
      s.frontierHeight.value = 1800
      const w = await render(register)
      await fill(w, t)
      expect(w.find('[data-slot="admin-blocked"]').exists()).toBe(true)
      const before = reads.length
      // A send through the service stands in for the status-only send.
      await useAdmin().send(actionFor('SetPeripheryConfig'), texts)
      await flushPromises()
      expect(sends).toHaveLength(1)
      await vi.waitFor(() => expect(w.text()).toContain('Ready to execute'))
      expect(reads.length).toBeGreaterThan(before)
    })

    it('reads the record again after a send that failed', async () => {
      const t = rtexts(due)
      const box = { record: recordOf(t, { status: 0 }) as ReturnType<typeof recordOf> | null }
      const reads = nodeWith(box)
      liveService(async () => {
        box.record = recordOf(t)
        throw new AdminSendError('Settlement refused this send.', 'cd'.repeat(32), true)
      })
      s.challenges.value = [dueFor(t)]
      s.frontierHeight.value = 1800
      const w = await render(register)
      await fill(w, t)
      const before = reads.length
      await useAdmin().send(actionFor('SetPeripheryConfig'), texts)
      await flushPromises()
      await vi.waitFor(() => expect(w.text()).toContain('Ready to execute'))
      expect(reads.length).toBeGreaterThan(before)
    })

    it('keeps the record cache when the gate refuses the account or a proposal is blocked', async () => {
      const t = rtexts(due)
      const reads = nodeWith({ record: recordOf(t, { status: 0 }) })
      const sends = liveService(async () => 'cd'.repeat(32))
      s.challenges.value = [dueFor(t)]
      s.frontierHeight.value = 1800
      const admin = useAdmin()
      await admin.loadDomain(30)
      expect(admin.records.value.has(30)).toBe(true)
      await admin.send(register, t)
      expect(admin.error.value).toContain('Status 1 differs')
      expect(admin.records.value.has(30)).toBe(true)
      await disconnectWallet()
      await connectWallet('z1qqjnwjjpnue8xmmpanz6csze6tcmtzzdtfsww7')
      await admin.send(register, t)
      expect(admin.error.value).toBe('Only the network administrator can send this.')
      expect(admin.records.value.has(30)).toBe(true)
      expect(sends).toEqual([])
      expect(reads.length).toBeGreaterThan(0)
    })

    it('rereads the record at the click, so a record that changed after the badge showed blocks the send', async () => {
      const t = rtexts({ status: '0' })
      const box = { record: recordOf(t) as ReturnType<typeof recordOf> | null }
      nodeWith(box)
      const sends = liveService(async () => 'cd'.repeat(32))
      s.challenges.value = [dueFor(t)]
      s.frontierHeight.value = 1800
      const w = await render(register)
      await fill(w, t)
      await vi.waitFor(() => expect(w.text()).toContain('Ready to execute'))
      box.record = recordOf(t, { withdrawalDelay: 5 })
      const admin = useAdmin()
      await admin.send(register, t)
      expect(sends).toEqual([])
      expect(admin.error.value).toContain('withdrawalDelay')
    })

    it('sends once when the button is clicked twice while the record is read', async () => {
      const t = rtexts({ status: '0' })
      const box = { record: recordOf(t) as ReturnType<typeof recordOf> | null, hold: undefined as Promise<void> | undefined }
      nodeWith(box)
      const sends = liveService(async () => 'cd'.repeat(32))
      s.challenges.value = [dueFor(t)]
      s.frontierHeight.value = 1800
      const w = await render(register)
      await fill(w, t)
      await vi.waitFor(() => expect(w.text()).toContain('Ready to execute'))
      let release: () => void = () => undefined
      box.hold = new Promise<void>((resolve) => (release = resolve))
      await submit(w).trigger('click')
      await submit(w).trigger('click')
      release()
      await flushPromises()
      expect(sends).toHaveLength(1)
    })

    it('sends nothing when the record cannot be read at the click', async () => {
      const t = rtexts({ status: '0' })
      const box = { record: recordOf(t) as ReturnType<typeof recordOf> | null, failRead: false }
      nodeWith(box)
      const sends = liveService(async () => 'cd'.repeat(32))
      s.challenges.value = [dueFor(t)]
      s.frontierHeight.value = 1800
      const w = await render(register)
      await fill(w, t)
      await vi.waitFor(() => expect(w.text()).toContain('Ready to execute'))
      box.failRead = true
      const admin = useAdmin()
      await admin.send(register, t)
      expect(sends).toEqual([])
      expect(admin.error.value).toContain("has not read domain 30's record")
      expect(admin.records.value.has(30)).toBe(false)
    })

    it('sends nothing when a change pending since the badge showed would make Settlement refuse', async () => {
      const t = rtexts({ status: '0' })
      const box = { record: recordOf(t) as ReturnType<typeof recordOf> | null, challenges: undefined as SettlementTimeChallenge[] | undefined }
      nodeWith(box)
      const sends = liveService(async () => 'cd'.repeat(32))
      s.challenges.value = [dueFor(t)]
      s.frontierHeight.value = 1800
      const w = await render(register)
      await fill(w, t)
      await vi.waitFor(() => expect(w.text()).toContain('Ready to execute'))
      const pendingConfig = new SettlementTimeChallenge('SetDomainConfig/30', Hash.parse('cd'.repeat(32)), 1790, 1900, 2900, false)
      box.challenges = [dueFor(t), pendingConfig]
      const admin = useAdmin()
      await admin.send(register, t)
      expect(sends).toEqual([])
      expect(admin.error.value).toContain('A SetDomainConfig change is pending')
    })

    it('does not execute when the pending proposal changed or vanished during the reread', async () => {
      const t = rtexts({ status: '0' })
      const box = { record: recordOf(t) as ReturnType<typeof recordOf> | null, challenges: undefined as SettlementTimeChallenge[] | undefined }
      nodeWith(box)
      const sends = liveService(async () => 'cd'.repeat(32))
      s.challenges.value = [dueFor(t)]
      s.frontierHeight.value = 1800
      const w = await render(register)
      await fill(w, t)
      await vi.waitFor(() => expect(w.text()).toContain('Ready to execute'))
      const key = hashOf(register, paramsOf(t)).key
      box.challenges = [new SettlementTimeChallenge(key, Hash.parse('ef'.repeat(32)), 1700, 1800, 2800, false)]
      const admin = useAdmin()
      await admin.send(register, t)
      expect(admin.error.value).toContain('another proposal now holds this key')
      s.challenges.value = [dueFor(t)]
      box.challenges = []
      await admin.send(register, t)
      expect(admin.error.value).toContain('no change is pending under this key')
      expect(sends).toEqual([])
    })

    it('still sends when the pending proposal lapsed during the reread, which starts a new challenge', async () => {
      const t = rtexts({ status: '0' })
      const box = { record: recordOf(t) as ReturnType<typeof recordOf> | null, challenges: undefined as SettlementTimeChallenge[] | undefined }
      nodeWith(box)
      const sends = liveService(async () => 'cd'.repeat(32))
      s.challenges.value = [dueFor(t)]
      s.frontierHeight.value = 1800
      const w = await render(register)
      await fill(w, t)
      await vi.waitFor(() => expect(w.text()).toContain('Ready to execute'))
      const { key, hash } = hashOf(register, paramsOf(t))
      box.challenges = [new SettlementTimeChallenge(key, Hash.parse(hash), 1700, 1800, 1800, false)]
      const admin = useAdmin()
      await admin.send(register, t)
      expect(admin.error.value).toBeNull()
      expect(sends).toHaveLength(1)
    })

    it('sends nothing when the pending changes cannot be read at the click', async () => {
      const t = rtexts({ status: '0' })
      const box = { record: recordOf(t) as ReturnType<typeof recordOf> | null, failOverview: false }
      nodeWith(box)
      const sends = liveService(async () => 'cd'.repeat(32))
      s.challenges.value = [dueFor(t)]
      s.frontierHeight.value = 1800
      const w = await render(register)
      await fill(w, t)
      await vi.waitFor(() => expect(w.text()).toContain('Ready to execute'))
      box.failOverview = true
      const admin = useAdmin()
      await admin.send(register, t)
      expect(sends).toEqual([])
      expect(admin.error.value).toContain('could not read Settlement')
    })

    const DEFAULT_CONFIG = Buffer.from(rtexts().runtimeConfig, 'hex')
    const PROPOSES = 'The send succeeds with no visible change'
    const atOnce = (w: Awaited<ReturnType<typeof render>>) => w.find('[data-slot="admin-at-once"]')

    it('says that the first send registers a new domain at once, and sends it', async () => {
      const t = rtexts()
      const box = { record: null as ReturnType<typeof recordOf> | null }
      nodeWith(box)
      const sends = liveService(async () => {
        box.record = recordOf(t, { runtimeConfig: DEFAULT_CONFIG })
        return 'cd'.repeat(32)
      })
      s.challenges.value = []
      const w = await render(register)
      await fill(w, t)
      expect(atOnce(w).text()).toContain('This send registers the domain at once')
      expect(atOnce(w).text()).toContain('There is no delay and no second send.')
      expect(w.text()).not.toContain(PROPOSES)
      const button = w.findAll('button').find((b) => b.text() === 'Register the domain')!
      await button.trigger('click')
      await flushPromises()
      expect(sends).toEqual([t])

      expect(w.find('[data-slot="admin-done"]').text()).toBe('Settlement registered the domain.')
      // The same values again would change nothing. That is about a next send, so it waits until they are typed again.
      await vi.waitFor(() => expect(submit(w).attributes('disabled')).toBeDefined())
      expect(w.find('[data-slot="admin-blocked"]').exists()).toBe(false)
      await fill(w, { status: '1' })
      await fill(w, { status: t.status })
      expect(w.find('[data-slot="admin-done"]').exists()).toBe(false)
      expect(w.find('[data-slot="admin-blocked"]').text()).toContain('Domain 30 already has this runtime config and status')
      expect(atOnce(w).exists()).toBe(false)
      expect(submit(w).text()).toBe('Propose')
      expect(submit(w).attributes('disabled')).toBeDefined()
    })

    it.each([
      ['pauses', 'nothing', '1', 0],
      ['activates', 'nothing', '0', 1],
      ['pauses', 'another runtime config', '1', 0],
    ])('says that a send %s the domain at once while %s is pending', async (verb, pending, status, stored) => {
      const t = rtexts({ status })
      const box = { record: recordOf(t, { status: stored, runtimeConfig: DEFAULT_CONFIG }) as ReturnType<typeof recordOf> | null }
      nodeWith(box)
      liveService(async () => {
        box.record = recordOf(t, { status: Number(status), runtimeConfig: DEFAULT_CONFIG })
        return 'cd'.repeat(32)
      })
      s.challenges.value =
        pending === 'nothing' ? [] : [new SettlementTimeChallenge('RegisterDomain/30', Hash.parse('ef'.repeat(32)), 1700, 1900, 2900, false)]
      const w = await render(register)
      await fill(w, t)
      expect(atOnce(w).text()).toContain(`This send ${verb} the domain at once`)
      expect(atOnce(w).text()).not.toContain('The runtime config does.')
      expect(w.text()).not.toContain(PROPOSES)
      expect(w.text()).not.toContain('restarts the challenge')
      const button = w.findAll('button').find((b) => b.text() === 'Change the status')!
      expect(button.attributes('disabled')).toBeUndefined()
      await button.trigger('click')
      await flushPromises()
      expect(w.find('[data-slot="admin-done"]').text()).toBe('Settlement changed the status.')
      await vi.waitFor(() => expect(submit(w).attributes('disabled')).toBeDefined())
      expect(w.find('[data-slot="admin-blocked"]').exists()).toBe(false)
      expect(w.find('[data-slot="admin-state"]').exists()).toBe(pending !== 'nothing')
    })

    const { SINGLE, ROUND_ROBIN } = settlement.ProposerPolicy
    it.each<[string, Record<string, string>, Record<string, number | Buffer> | null, string]>([
      ['other delays', { withdrawalDelay: '100801' }, { withdrawalDelay: 100800 }, "withdrawalDelay 100801 differs from the domain's 100800."],
      ['other delays and the stored status', { withdrawalDelay: '100801', status: '0' }, { withdrawalDelay: 100800 }, 'withdrawalDelay 100801 differs'],
      ['another proposer policy', { proposerPolicy: String(ROUND_ROBIN) }, { proposerPolicy: SINGLE }, `proposerPolicy ${ROUND_ROBIN} differs from the stored ${SINGLE}.`],
      ['an id that is not the next', {}, null, 'Domain 29 is not registered.'],
    ])('promises nothing of a send with %s, which Settlement refuses', async (_what, over, stored, reason) => {
      const t = rtexts({ status: '1', ...over })
      nodeWith({ record: stored && recordOf(t, { status: 0, ...stored }), previous: null })
      const sends = liveService(async () => 'cd'.repeat(32))
      s.challenges.value = []
      const w = await render(register)
      await fill(w, t)
      await vi.waitFor(() => expect(w.find('[data-slot="admin-blocked"]').text()).toContain(reason))
      expect(atOnce(w).exists()).toBe(false)
      expect(w.text()).not.toContain(PROPOSES)
      expect(w.findAll('button').at(-1)!.attributes('disabled')).toBeDefined()
      await useAdmin().send(register, t)
      expect(sends).toEqual([])
      expect(useAdmin().error.value).toContain(reason)
    })

    it('does not ask again at once for a record that cannot be read', async () => {
      const t = rtexts()
      const box = { record: null as ReturnType<typeof recordOf> | null, failPrevious: true }
      const reads = nodeWith(box)
      liveService(async () => 'cd'.repeat(32))
      s.challenges.value = []
      const w = await render(register)
      await fill(w, t)
      await vi.waitFor(() => expect(reads).toContain(29))
      for (let i = 0; i < 5; i++) await flushPromises()
      expect(reads).toEqual([30, 29])
      expect(w.find('[data-slot="admin-blocked"]').text()).toContain('has not read whether domain 29 is registered')
      box.failPrevious = false
      s.frontierHeight.value++
      await vi.waitFor(() => expect(atOnce(w).text()).toContain('This send registers the domain at once'))
      expect(reads).toEqual([30, 29, 29])
    })

    it('says that a single proposer is refused while more than one executor is active', async () => {
      const t = rtexts()
      nodeWith({ record: null })
      liveService(async () => 'cd'.repeat(32))
      s.challenges.value = []
      const [active, leaving] = [settlement.ExecutorStatus.ACTIVE, settlement.ExecutorStatus.ACTIVE + 1]
      const w = await render(register)
      await fill(w, t)
      await vi.waitFor(() => expect(atOnce(w).exists()).toBe(true))
      const note = async (statuses: number[], proposerPolicy: number) => {
        s.executors.value = statuses.map((status) => ({ status })) as never
        await fill(w, { proposerPolicy: String(proposerPolicy) })
        return atOnce(w).text().replace(/\s+/g, ' ')
      }
      expect(await note([active, active], SINGLE)).toContain(`Settlement refuses the policy ${SINGLE}, a single proposer, while more than one executor is active. 2 are registered as active.`)
      expect(await note([active, leaving], SINGLE)).not.toContain('single proposer')
      expect(await note([active, active], ROUND_ROBIN)).not.toContain('single proposer')
      s.executors.value = []
    })

    it('asks another node anew, and drops the late answer of the one before', async () => {
      const t = rtexts()
      const { currentNode } = useNetwork()
      const before = currentNode.value
      const stored = recordOf(t, { runtimeConfig: DEFAULT_CONFIG })
      const box = { record: stored as ReturnType<typeof recordOf> | null, hold: undefined as Promise<void> | undefined }
      const reads = nodeWith(box)
      liveService(async () => 'cd'.repeat(32))
      s.challenges.value = []
      const w = await render(register)
      await fill(w, t)
      await vi.waitFor(() => expect(w.find('[data-slot="admin-blocked"]').text()).toContain('Domain 30 already has'))

      let release: () => void = () => undefined
      box.hold = new Promise<void>((resolve) => (release = resolve))
      const admin = useAdmin()
      const late = admin.loadDomain(30)
      const asked = reads.length
      Object.assign(box, { record: null, hold: undefined })
      currentNode.value = 'ws://other'
      await vi.waitFor(() => expect(atOnce(w).text()).toContain('This send registers the domain at once'))
      expect(reads.slice(asked)).toEqual([30, 29])
      box.record = stored
      release()
      await late
      expect(admin.records.value.get(30)).toBeNull()
      currentNode.value = before
      await flushPromises()
    })

    it('says that only the runtime config waits when a send changes the status too', async () => {
      const t = rtexts({ status: '1' })
      nodeWith({ record: recordOf(t, { status: 0 }) })
      liveService(async () => 'cd'.repeat(32))
      s.challenges.value = []
      const w = await render(register)
      await fill(w, t)
      expect(atOnce(w).text()).toContain('This send pauses the domain at once')
      expect(atOnce(w).text()).toContain('The runtime config does.')
      expect(w.text()).not.toContain(PROPOSES)
      expect(submit(w).text()).toBe('Propose')
      await submit(w).trigger('click')
      await flushPromises()
      expect(w.find('[data-slot="admin-done"]').text()).toBe('Settlement changed the status. The runtime config waits for the delay.')
    })

    it('proposes a changed runtime config of a registered domain as before', async () => {
      const t = rtexts()
      nodeWith({ record: recordOf(t) })
      liveService(async () => 'cd'.repeat(32))
      s.challenges.value = []
      const w = await render(register)
      await fill(w, t)
      expect(w.text()).toContain(PROPOSES)
      expect(atOnce(w).exists()).toBe(false)
      expect(submit(w).text()).toBe('Propose')
      expect(submit(w).attributes('disabled')).toBeUndefined()
    })

    it('claims no change at once for a proposal that is not due, since Settlement refuses the send', async () => {
      const t = rtexts({ status: '1' })
      nodeWith({ record: recordOf(t, { status: 0 }) })
      liveService(async () => 'cd'.repeat(32))
      const { key, hash } = hashOf(register, paramsOf(t))
      s.challenges.value = [new SettlementTimeChallenge(key, Hash.parse(hash), 1700, 1900, 2900, false)]
      s.frontierHeight.value = 1800
      const w = await render(register)
      await fill(w, t)
      expect(w.find('[data-slot="admin-state"]').text()).toContain('Pending, 100 momentums to go')
      expect(atOnce(w).exists()).toBe(false)
      expect(submit(w).attributes('disabled')).toBeDefined()
    })

    it('sends nothing while the domain record is not read', async () => {
      const t = rtexts()
      const box = { record: null as ReturnType<typeof recordOf> | null, failRead: true }
      nodeWith(box)
      const sends = liveService(async () => 'cd'.repeat(32))
      s.challenges.value = []
      const w = await render(register)
      await fill(w, t)
      expect(w.find('[data-slot="admin-blocked"]').text()).toContain("The console has not read domain 30's record")
      expect(submit(w).attributes('disabled')).toBeDefined()
      const admin = useAdmin()
      await admin.send(register, t)
      expect(sends).toEqual([])
      expect(admin.error.value).toContain("has not read domain 30's record")
    })

    it('sends nothing when the domain was registered after the form said the send registers it', async () => {
      const t = rtexts()
      const box = { record: null as ReturnType<typeof recordOf> | null }
      nodeWith(box)
      const sends = liveService(async () => 'cd'.repeat(32))
      s.challenges.value = []
      const w = await render(register)
      await fill(w, t)
      expect(atOnce(w).exists()).toBe(true)
      box.record = recordOf(t)
      const admin = useAdmin()
      await admin.send(register, t)
      expect(sends).toEqual([])
      expect(admin.error.value).toContain("Domain 30's record changed while the console checked it")
    })

    it('reads no domain record for a due method that is not RegisterDomain', async () => {
      const reads = nodeWith({ record: null })
      liveService(async () => 'cd'.repeat(32))
      s.challenges.value = [challenge(hashed.hash, 1700)]
      s.frontierHeight.value = 1800
      const w = await render()
      await fill(w, texts)
      await vi.waitFor(() => expect(w.text()).toContain('Ready to execute'))
      expect(reads).toEqual([])
    })

    it('shows a lapsed proposal as Propose with the new-challenge alert', async () => {
      liveService(async () => 'cd'.repeat(32))
      s.challenges.value = [challenge(hashed.hash, 1800)]
      s.frontierHeight.value = 2800
      const w = await render()
      await fill(w, texts)
      expect(w.find('[data-slot="admin-state"]').text()).toContain('Lapsed at height 2800')
      expect(w.text()).toContain('Sending these values starts a new challenge.')
      expect(submit(w).text()).toBe('Propose')
      expect(submit(w).attributes('disabled')).toBeUndefined()
    })
  })

  it('names the bound and disables the button for a withdrawal delay below the network minimum', async () => {
    fakeService()
    const w = await render(actionFor('SetDomainConfig'))
    await fill(w, { domainId: '3', withdrawalDelay: '29', runtimeUpgradeDelay: '120000' })
    expect(w.find('[data-slot="admin-problem"]').text()).toContain('from 30 to 120960')
    expect(submit(w).attributes('disabled')).toBeDefined()
  })

  it('names the bound and disables the button for a fallback delay past the network maximum', async () => {
    fakeService()
    const w = await render()
    await fill(w, { znnPerByteOfPayload: '1', znnPerByteOfState: '2', fallbackDelay: '16' })
    expect(w.find('[data-slot="admin-problem"]').text()).toContain('from 6 to 15')
    expect(submit(w).attributes('disabled')).toBeDefined()
  })
})
