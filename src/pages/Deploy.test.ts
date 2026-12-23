import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { Hash } from 'znn-typescript-sdk'
import { WASM_DEPLOYER } from 'zeno-client'
import { h } from 'vue'
import { TooltipProvider } from 'nom-ui-vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { AccountService, ContractRegistryService, SettlementService, ZenonService } from '@/core'
import { DOMAIN_RUNTIME_CONFIG, connectWallet, disconnectWallet } from '@/core/composables/call-test-helpers'
import { useNetwork } from '@/core/composables/useNetwork'
import { setTrackerFactory } from '@/core/composables/useTxTracker'
import { setDeployService, useDeploy } from '@/core/composables/useDeploy'
import type { TxTrackerService } from '@/core/tx-tracker-service'
import type { DeployService } from '@/core/deploy-service'
import { anyRoute, useFakeNode } from '../../test/helpers'
import Deploy from './Deploy.vue'

const fixture = (name: string) => readFileSync(join(__dirname, '../../test/fixtures', name))
const toFile = (bytes: Uint8Array, name: string) => new File([bytes as BlobPart], name)
const WASM = toFile(Uint8Array.from(fixture('vault.wasm')), 'vault.wasm')
const INTERFACE = toFile(Uint8Array.from(fixture('vault.interface.json')), 'vault.interface.json')
const CONTRACT = 'ab'.repeat(32)

let router: ReturnType<typeof createRouter>

async function render(path: string) {
  router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/deploy', component: Deploy }, anyRoute],
  })
  await router.push(path)
  await router.isReady()
  const wrapper = mount(
    { render: () => h(TooltipProvider, null, () => h(Deploy)) },
    { global: { plugins: [router] } }
  )
  await flushPromises()
  return wrapper
}

/** Stands in for the node-backed services the page reads, so no test opens a node connection. */
function stubNodeServices() {
  useFakeNode()
  vi.spyOn(SettlementService, 'getInstance').mockReturnValue({
    getPeripheryConfig: async () => ({ znnPerByteOfPayload: 100n }),
    getDomain: async () => ({ status: 0, runtimeConfig: DOMAIN_RUNTIME_CONFIG }),
    getChunkedInputRecords: async () => ({ list: [] }),
    getDomains: async () => ({ list: [], count: 0 }),
    getPauseState: async () => null,
    getExecutorSet: async () => ({ list: [] }),
    getFeeInfo: async () => null,
    getTimeChallenges: async () => ({ list: [] }),
    getFrontierHeight: async () => 100,
  } as unknown as SettlementService)
  vi.spyOn(AccountService, 'getInstance').mockReturnValue({
    getPlasma: async () => ({ currentPlasma: 500_000 }),
  } as unknown as AccountService)
}

const PANEL = '[data-slot="dry-run"]'

describe('Deploy page test panel', () => {
  beforeEach(() => {
    stubNodeServices()
    setDeployService({ journals: async () => [] } as unknown as DeployService)
    useDeploy().reset()
    useDeploy().configureUpgrade(null)
  })
  afterEach(() => {
    setDeployService(null)
    vi.restoreAllMocks()
  })

  it('shows no panel before a module is loaded and shows it once the module loads', async () => {
    const w = await render('/deploy')
    expect(w.find(PANEL).exists()).toBe(false)
    await useDeploy().loadModule(WASM)
    await flushPromises()
    expect(w.find(PANEL).exists()).toBe(true)
  })

  it('keeps the panel when the interface file loads and hides it when the interface file is invalid', async () => {
    const w = await render('/deploy')
    await useDeploy().loadModule(WASM)
    await useDeploy().loadInterface(INTERFACE)
    await flushPromises()
    expect(w.find(PANEL).exists()).toBe(true)
    await useDeploy().loadInterface(toFile(new TextEncoder().encode('{"interface_version":1}'), 'bad.json'))
    await flushPromises()
    expect(useDeploy().interfaceError.value).not.toBeNull()
    expect(w.find(PANEL).exists()).toBe(false)
  })

  it('shows no panel in upgrade mode', async () => {
    const w = await render(`/deploy?upgrade=${CONTRACT}`)
    await useDeploy().loadModule(WASM)
    await flushPromises()
    expect(useDeploy().mode.value).toBe('upgrade')
    expect(w.find(PANEL).exists()).toBe(false)
  })
})

const TX = 'ee'.repeat(32)
const DEPLOYED = 'cd'.repeat(32)

const button = (w: Awaited<ReturnType<typeof render>>, text: string) =>
  w.findAll('button').find((b) => b.text().includes(text))

describe('Deploy page domain', () => {
  const preflight: number[] = []
  const begun: number[] = []
  const add = vi.fn(async () => undefined)
  const setInterface = vi.fn(async () => undefined)
  let saved = true
  const keepForCode = vi.fn(async () => undefined)
  const NEW_CODE = '44'.repeat(32)
  let proof: unknown
  const follow = vi.fn()
  let sendHash = TX
  let codeHash = 'aa'.repeat(32)
  let holdResume = false
  let refused = false
  const reason = 'Settlement refused the finalize. Domain 1 is paused.'

  beforeEach(async () => {
    follow.mockClear()
    refused = false
    sendHash = TX
    codeHash = 'aa'.repeat(32)
    holdResume = false
    preflight.length = 0
    begun.length = 0
    add.mockClear()
    setInterface.mockClear()
    saved = true
    keepForCode.mockClear()
    proof = { state: 'verified' }
    stubNodeServices()
    vi.spyOn(ContractRegistryService, 'getInstance').mockReturnValue({
      add,
      setInterface,
      get: async () => (saved ? {} : null),
      keepForCode,
    } as unknown as ContractRegistryService)
    setTrackerFactory(
      () =>
        ({
          follow: (_hash: string, onUpdate: (state: unknown) => void) => {
            follow()
            onUpdate({
              sendHash,
              refused,
              stage: 'finalized',
              proof,
              receipt: {
                receipt: { status: 'SUCCESS', contractId: DEPLOYED, gasUsed: 1n, abortCode: 0 },
                events: [],
                outbox: [],
                returnData: '',
              },
            })
            return () => undefined
          },
        }) as unknown as TxTrackerService
    )
    setDeployService({
      journals: async () => [],
      preflight: async (input: { domainId: number }) => {
        preflight.push(input.domainId)
        return []
      },
      journal: async () => null,
      begin: async (input: { domainId: number; deployer: string; mode: string; upgradeContractId: string | null }) => {
        begun.push(input.domainId)
        return {
          id: 'j',
          kind: input.mode,
          contractId: input.upgradeContractId ?? undefined,
          domainId: input.domainId,
          deployer: input.deployer,
          codeHash,
          chunkCount: 1,
          steps: [{ id: 's', kind: 'finalize', status: 'published', hash: TX }],
        }
      },
      resume: async () => (holdResume ? new Promise<never>(() => undefined) : 'submitted'),
      matches: () => true,
      save: async () => undefined,
      refusalReason: async () => reason,
    } as unknown as DeployService)
    useDeploy().reset()
    useDeploy().configureUpgrade(null)
    await connectWallet()
  })
  afterEach(async () => {
    setDeployService(null)
    setTrackerFactory(null)
    await disconnectWallet()
    vi.restoreAllMocks()
  })

  async function toReview(w: Awaited<ReturnType<typeof render>>) {
    await useDeploy().loadModule(WASM)
    await flushPromises()
    await button(w, 'Continue')!.trigger('click')
    await flushPromises()
    await button(w, 'Review')!.trigger('click')
    await vi.waitFor(() => expect(useDeploy().step.value).toBe(3))
    await flushPromises()
  }

  it('reviews, sends and links to the domain of ?domain=, not the settings domain', async () => {
    const w = await render('/deploy?domain=2')
    await toReview(w)
    expect(preflight).toEqual([2])
    expect(w.find('[data-slot="planned-domain"]').text()).toBe('2')
    await button(w, 'Send')!.trigger('click')
    await vi.waitFor(() => expect(w.find('[data-slot="deploy-success"]').exists()).toBe(true))
    expect(begun).toEqual([2])
    expect(w.find('[data-slot="deploy-success"] a').attributes('href')).toBe(`/contracts/2/${DEPLOYED}`)
    expect(w.find('[data-slot="journal-domain-result"]').text()).toBe('2')
    w.unmount()
  })

  it.each([
    ['failed', { state: 'failed', reason: 'x' }],
    ['waiting', { state: 'waiting', reason: 'x', bindingsChecked: true }],
  ])('shows no outcome and records no contract for a %s receipt check', async (state, value) => {
    proof = value
    const w = await render('/deploy?domain=2')
    await toReview(w)
    await button(w, 'Send')!.trigger('click')
    await vi.waitFor(() => expect(useDeploy().step.value).toBe(5))
    await flushPromises()
    expect(w.find('[data-slot="deploy-success"]').exists()).toBe(false)
    expect(add).not.toHaveBeenCalled()
    if (state === 'failed') {
      expect(w.find('[data-slot="deploy-check"]').text()).toContain('x')
      expect(w.find('[data-slot="deploy-check"] a').attributes('href')).toBe(`/tx/${TX}`)
      expect(w.find('[data-slot="deploy-waiting"]').exists()).toBe(false)
    } else {
      expect(w.find('[data-slot="deploy-waiting"]').text()).toContain('x')
      expect(w.find('[data-slot="deploy-check"]').exists()).toBe(false)
    }
    w.unmount()
  })

  it.each([
    ['waiting', { state: 'waiting', reason: 'x', bindingsChecked: true, latestChecked: true }, false],
    ['failed', { state: 'failed', reason: 'x', latestChecked: true }, true],
  ])('shows the outcome of a %s finalize receipt whose latest copy passed', async (_state, value, finality) => {
    proof = value
    const w = await render('/deploy?domain=2')
    await toReview(w)
    await button(w, 'Send')!.trigger('click')
    await vi.waitFor(() => expect(w.find('[data-slot="deploy-success"]').exists()).toBe(true))
    expect(add).toHaveBeenCalledTimes(1)
    expect(w.find('[data-slot="deploy-check"]').exists()).toBe(false)
    const alert = w.find('[data-slot="deploy-finality"]')
    expect(alert.exists()).toBe(finality)
    if (finality) {
      expect(alert.text()).toContain('x')
      expect(alert.text()).toContain('failed its finality check')
    }
    w.unmount()
  })

  it('stops following the finalize after the deploy resets, so a node switch records nothing', async () => {
    const w = await render('/deploy?domain=2')
    await toReview(w)
    await button(w, 'Send')!.trigger('click')
    await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(1))
    expect(follow).toHaveBeenCalledTimes(1)
    useDeploy().reset()
    codeHash = 'bb'.repeat(32)
    holdResume = true
    await toReview(w)
    await button(w, 'Send')!.trigger('click')
    await vi.waitFor(() => expect(useDeploy().step.value).toBe(4))
    const { isChecking } = useNetwork()
    isChecking.value = true
    await flushPromises()
    vi.spyOn(ZenonService.getInstance(), 'getNodeUrl').mockReturnValue('ws://other')
    isChecking.value = false
    await flushPromises()
    expect(follow).toHaveBeenCalledTimes(1)
    expect(add).toHaveBeenCalledTimes(1)
    expect(add).not.toHaveBeenCalledWith(expect.objectContaining({ sourceCodeHash: codeHash }))
    w.unmount()
  })

  it('records no contract when the receipt state belongs to a send other than the journal finalize', async () => {
    sendHash = 'ff'.repeat(32)
    const w = await render('/deploy?domain=2')
    await toReview(w)
    await button(w, 'Send')!.trigger('click')
    await vi.waitFor(() => expect(w.find('[data-slot="deploy-success"]').exists()).toBe(true))
    await flushPromises()
    expect(add).not.toHaveBeenCalled()
    w.unmount()
  })

  it('shows the fixed sentence while no receipt check has run', async () => {
    proof = { state: 'bound' }
    const w = await render('/deploy?domain=2')
    await toReview(w)
    await button(w, 'Send')!.trigger('click')
    await vi.waitFor(() => expect(useDeploy().step.value).toBe(5))
    await flushPromises()
    expect(w.find('[data-slot="deploy-waiting"]').text()).toContain('Waiting for the batch that holds the finalize.')
    w.unmount()
  })

  it('falls back to the default domain without ?domain=', async () => {
    const w = await render('/deploy')
    await toReview(w)
    expect(preflight).toEqual([1])
    expect(w.find('[data-slot="planned-domain"]').text()).toBe('1')
    w.unmount()
  })

  it('returns to step 2 with no plan when the page domain changes at the review', async () => {
    const w = await render('/deploy?domain=2')
    await toReview(w)
    await router.push('/deploy')
    await flushPromises()
    expect(useDeploy().step.value).toBe(2)
    expect(useDeploy().plan.value).toBeNull()
    expect(useDeploy().plannedDomainId.value).toBeNull()
    w.unmount()
  })

  it('keeps the sent domain when the page domain changes after the send', async () => {
    const w = await render('/deploy?domain=2')
    await toReview(w)
    await button(w, 'Send')!.trigger('click')
    await vi.waitFor(() => expect(useDeploy().step.value).toBe(5))
    await router.push('/deploy?domain=3')
    await flushPromises()
    expect(useDeploy().step.value).toBe(5)
    expect(w.find('[data-slot="journal-domain-result"]').text()).toBe('2')
    expect(w.find('[data-slot="deploy-success"] a').attributes('href')).toBe(`/contracts/2/${DEPLOYED}`)
    w.unmount()
  })

  it.each(['abc', '-2', '1.5', ''])('falls back to the default domain for ?domain=%s', async (value) => {
    const w = await render(`/deploy?domain=${value}`)
    await toReview(w)
    expect(preflight).toEqual([1])
    w.unmount()
  })

  it('keeps the Configure step and reviews the new domain when the domain changes at step 2', async () => {
    const w = await render('/deploy?domain=2')
    await useDeploy().loadModule(WASM)
    await flushPromises()
    await button(w, 'Continue')!.trigger('click')
    await flushPromises()
    expect(useDeploy().step.value).toBe(2)
    await router.push('/deploy?domain=3')
    await flushPromises()
    expect(useDeploy().step.value).toBe(2)
    expect(useDeploy().plan.value).toBeNull()
    await button(w, 'Review')!.trigger('click')
    await vi.waitFor(() => expect(useDeploy().step.value).toBe(3))
    expect(preflight).toEqual([3])
    expect(w.find('[data-slot="planned-domain"]').text()).toBe('3')
    w.unmount()
  })

  it('writes the chosen domain to the query from the Configure select', async () => {
    const w = await render('/deploy')
    await useDeploy().loadModule(WASM)
    await flushPromises()
    await button(w, 'Continue')!.trigger('click')
    await flushPromises()
    w.findComponent({ name: 'DomainSelect' }).vm.$emit('update:modelValue', 5)
    await flushPromises()
    expect(router.currentRoute.value.query.domain).toBe('5')
    await button(w, 'Review')!.trigger('click')
    await vi.waitFor(() => expect(useDeploy().step.value).toBe(3))
    expect(preflight).toEqual([5])
    w.unmount()
  })

  it('discards the plan of an upgrade and returns to the first step when the domain changes', async () => {
    const w = await render(`/deploy?upgrade=${CONTRACT}&domain=2`)
    await useDeploy().loadModule(WASM)
    await flushPromises()
    await button(w, 'Continue')!.trigger('click')
    await vi.waitFor(() => expect(useDeploy().step.value).toBe(3))
    expect(preflight).toEqual([2])
    await router.push(`/deploy?upgrade=${CONTRACT}&domain=3`)
    await flushPromises()
    expect(useDeploy().step.value).toBe(1)
    expect(useDeploy().plan.value).toBeNull()
    w.unmount()
  })

  it('sends a retry to the reviewed domain after the page domain changed during a failed send', async () => {
    const w = await render('/deploy?domain=2')
    setDeployService({
      journals: async () => [],
      preflight: async () => [],
      journal: async () => null,
      begin: async (input: { domainId: number }) => {
        begun.push(input.domainId)
        return { id: 'j', kind: 'deploy', domainId: input.domainId, steps: [] }
      },
      resume: async () => 'failed',
    } as unknown as DeployService)
    await toReview(w)
    await button(w, 'Send')!.trigger('click')
    await vi.waitFor(() => expect(useDeploy().phase.value).toBe('failed'))
    await router.push('/deploy?domain=3')
    await flushPromises()
    await button(w, 'Retry')!.trigger('click')
    await flushPromises()
    expect(begun).toEqual([2, 2])
    w.unmount()
  })

  it('shows the upgrade target on the load, review, send and result steps', async () => {
    const w = await render(`/deploy?upgrade=${CONTRACT}&domain=1`)
    const target = () => w.find('[data-slot="deploy-target"]').html()
    expect(target()).toContain(CONTRACT)
    await useDeploy().loadModule(WASM)
    await flushPromises()
    await button(w, 'Continue')!.trigger('click')
    await vi.waitFor(() => expect(useDeploy().step.value).toBe(3))
    await flushPromises()
    expect(target()).toContain(CONTRACT)
    holdResume = true
    await button(w, 'Send')!.trigger('click')
    await vi.waitFor(() => expect(useDeploy().step.value).toBe(4))
    await flushPromises()
    expect(target()).toContain(CONTRACT)
    holdResume = false
    useDeploy().step.value = 5
    await flushPromises()
    expect(target()).toContain(CONTRACT)
    w.unmount()
  })

  describe('the interface file of an upgrade', () => {
    // The finalize's receipt, with the CodeHash it gave the contract.
    beforeEach(() => {
      const receipt = {
        receipt: { status: 'SUCCESS', contractId: DEPLOYED, gasUsed: 1n, abortCode: 0 },
        events: [],
        outbox: [],
        returnData: '55'.repeat(32) + NEW_CODE,
        input: { kind: 'ChunkedInputFinalize', targetContract: WASM_DEPLOYER.toString() },
      }
      setTrackerFactory(
        () =>
          ({
            follow: (_hash: string, onUpdate: (state: unknown) => void) => {
              onUpdate({ sendHash, stage: 'finalized', proof, receipt })
              return () => undefined
            },
          }) as unknown as TxTrackerService
      )
    })

    /** Runs an upgrade with the interface file `file` to its accepted receipt. */
    async function upgrade(file: File | null) {
      const w = await render(`/deploy?upgrade=${CONTRACT}&domain=1`)
      expect(w.text()).toContain('Drop the interface file here')
      await useDeploy().loadModule(WASM)
      if (file) await useDeploy().loadInterface(file)
      codeHash = useDeploy().moduleHash.value as string
      await flushPromises()
      await button(w, 'Continue')!.trigger('click')
      await vi.waitFor(() => expect(useDeploy().step.value).toBe(3))
      await flushPromises()
      await button(w, 'Send')!.trigger('click')
      await vi.waitFor(() => expect(w.find('[data-slot="deploy-success"]').exists()).toBe(true))
      await flushPromises()
      w.unmount()
    }

    it('replaces the saved one and is kept for the new code', async () => {
      await upgrade(INTERFACE)
      expect(setInterface).toHaveBeenCalledTimes(1)
      expect(setInterface).toHaveBeenCalledWith(1, DEPLOYED, expect.objectContaining({ code_hash: codeHash }), codeHash)
      expect(keepForCode).toHaveBeenCalledWith(NEW_CODE, expect.objectContaining({ code_hash: codeHash }))
    })

    it('does not bring back a contract that is not saved, or was removed', async () => {
      saved = false
      await upgrade(INTERFACE)
      expect(setInterface).not.toHaveBeenCalled()
      expect(keepForCode).toHaveBeenCalledWith(NEW_CODE, expect.objectContaining({ code_hash: codeHash }))
    })

    it('changes nothing when none is loaded', async () => {
      await upgrade(null)
      expect(setInterface).not.toHaveBeenCalled()
      expect(keepForCode).not.toHaveBeenCalled()
    })

    it('is only kept for its code after a deploy', async () => {
      const w = await render('/deploy?domain=2')
      await useDeploy().loadInterface(INTERFACE)
      await toReview(w)
      codeHash = useDeploy().moduleHash.value as string
      await button(w, 'Send')!.trigger('click')
      await vi.waitFor(() => expect(keepForCode).toHaveBeenCalledWith(NEW_CODE, expect.objectContaining({ code_hash: codeHash })))
      expect(setInterface).not.toHaveBeenCalled()
      w.unmount()
    })

    it('is kept by its code_hash from the send on, for a user who leaves before the receipt', async () => {
      setTrackerFactory(() => ({ follow: () => () => undefined }) as unknown as TxTrackerService)
      const w = await render(`/deploy?upgrade=${CONTRACT}&domain=1`)
      await useDeploy().loadModule(WASM)
      await useDeploy().loadInterface(INTERFACE)
      codeHash = useDeploy().moduleHash.value as string
      await flushPromises()
      await button(w, 'Continue')!.trigger('click')
      await vi.waitFor(() => expect(useDeploy().step.value).toBe(3))
      await flushPromises()
      expect(keepForCode).not.toHaveBeenCalled()
      await button(w, 'Send')!.trigger('click')
      await vi.waitFor(() => expect(keepForCode).toHaveBeenCalledWith(codeHash, expect.objectContaining({ code_hash: codeHash })))
      expect(setInterface).not.toHaveBeenCalled()
      w.unmount()
    })

    it('is kept as well when the page goes to the result without a send', async () => {
      const w = await render('/deploy?domain=1')
      await useDeploy().loadModule(WASM)
      await useDeploy().loadInterface(INTERFACE)
      expect(keepForCode).not.toHaveBeenCalled()
      useDeploy().step.value = 5
      await vi.waitFor(() => expect(keepForCode).toHaveBeenCalledWith(useDeploy().moduleHash.value, expect.anything()))
      w.unmount()
    })

    it('is dropped when the receipt belongs to a send other than the finalize', async () => {
      sendHash = 'ff'.repeat(32)
      const w = await render(`/deploy?upgrade=${CONTRACT}&domain=1`)
      await useDeploy().loadModule(WASM)
      await useDeploy().loadInterface(INTERFACE)
      codeHash = useDeploy().moduleHash.value as string
      await flushPromises()
      await button(w, 'Continue')!.trigger('click')
      await vi.waitFor(() => expect(useDeploy().step.value).toBe(3))
      await flushPromises()
      await button(w, 'Send')!.trigger('click')
      await vi.waitFor(() => expect(useDeploy().step.value).toBe(5))
      await flushPromises()
      expect(setInterface).not.toHaveBeenCalled()
      expect(keepForCode).not.toHaveBeenCalledWith(NEW_CODE, expect.anything())
      w.unmount()
    })
  })

  it('returns to the load step when the route moves to another upgrade target at the review', async () => {
    const other = 'cd'.repeat(32)
    const w = await render(`/deploy?upgrade=${CONTRACT}&domain=1`)
    await useDeploy().loadModule(WASM)
    await flushPromises()
    await button(w, 'Continue')!.trigger('click')
    await vi.waitFor(() => expect(useDeploy().step.value).toBe(3))
    await router.push(`/deploy?upgrade=${other}&domain=1`)
    await flushPromises()
    expect(useDeploy().step.value).toBe(1)
    expect(useDeploy().reviewed.value).toBeNull()
    expect(w.find('[data-slot="deploy-target"]').html()).toContain(other)
    w.unmount()
  })

  it('ends the finalize step with the cause when the tracker reports the finalize refused', async () => {
    refused = true
    const w = await render('/deploy?domain=1')
    await toReview(w)
    await button(w, 'Send')!.trigger('click')
    await vi.waitFor(() => expect(useDeploy().phase.value).toBe('failed'))
    await flushPromises()
    expect(useDeploy().step.value).toBe(4)
    expect(w.text()).toContain('Domain 1 is paused.')
    expect(button(w, 'Retry')).toBeDefined()
    w.unmount()
  })

  describe('a domain change while the plan builds', () => {
    const upgradeTo = (domain: number) => `/deploy?upgrade=${CONTRACT}&domain=${domain}`

    async function toBuilding(w: Awaited<ReturnType<typeof render>>) {
      await useDeploy().loadModule(WASM)
      await flushPromises()
      await button(w, 'Continue')!.trigger('click')
      await flushPromises()
    }

    it('drops a build that was waiting on the price read', async () => {
      let release: (v: unknown) => void = () => undefined
      vi.mocked(SettlementService.getInstance).mockReturnValue({
        getPeripheryConfig: () => new Promise((resolve) => (release = resolve)),
        getDomain: async () => ({ status: 0, runtimeConfig: DOMAIN_RUNTIME_CONFIG }),
        getChunkedInputRecords: async () => ({ list: [] }),
        getDomains: async () => ({ list: [], count: 0 }),
        getFrontierHeight: async () => 100,
      } as unknown as SettlementService)
      const w = await render(upgradeTo(2))
      await toBuilding(w)
      await router.push(upgradeTo(3))
      await flushPromises()
      release({ znnPerByteOfPayload: 100n })
      await flushPromises()
      expect(useDeploy().step.value).toBe(1)
      expect(useDeploy().plannedDomainId.value).toBeNull()
      expect(useDeploy().plan.value).toBeNull()
      expect(preflight).toEqual([])
      w.unmount()
    })

    it('drops a build that was waiting on the preflight', async () => {
      let release: (v: unknown[]) => void = () => undefined
      setDeployService({
        journals: async () => [],
        preflight: (input: { domainId: number }) => {
          preflight.push(input.domainId)
          return new Promise((resolve) => (release = resolve))
        },
      } as unknown as DeployService)
      const w = await render(upgradeTo(2))
      await toBuilding(w)
      await vi.waitFor(() => expect(preflight).toEqual([2]))
      await router.push(upgradeTo(3))
      await flushPromises()
      release([])
      await flushPromises()
      expect(useDeploy().step.value).toBe(1)
      expect(useDeploy().plannedDomainId.value).toBeNull()
      expect(useDeploy().plan.value).toBeNull()
      w.unmount()
    })

    it('keeps no stale plan when the build starts again', async () => {
      const w = await render(upgradeTo(2))
      await toBuilding(w)
      await vi.waitFor(() => expect(useDeploy().step.value).toBe(3))
      useDeploy().step.value = 1
      await flushPromises()
      let release: (v: unknown[]) => void = () => undefined
      setDeployService({
        journals: async () => [],
        preflight: () => new Promise((resolve) => (release = resolve)),
      } as unknown as DeployService)
      await button(w, 'Continue')!.trigger('click')
      await flushPromises()
      expect(useDeploy().plan.value).toBeNull()
      release([])
      w.unmount()
    })
  })

  it('shows the domain of each unfinished deploy', async () => {
    setDeployService({
      journals: async () => [
        { id: 'j', domainId: 4, codeHash: 'bb'.repeat(32), steps: [{ status: 'waiting' }] },
      ],
    } as unknown as DeployService)
    const w = await render('/deploy')
    expect(w.find('[data-slot="journal-domain"]').text()).toBe('Domain 4')
    w.unmount()
  })

  it('shows the policy and owner of an unfinished deploy and a link to continue an upgrade', async () => {
    setDeployService({
      journals: async () => [
        { id: 'd', kind: 'deploy', domainId: 1, codeHash: 'bb'.repeat(32), policy: 'OWNER_UPGRADEABLE', owner: 'z1qowner', steps: [{ status: 'waiting' }] },
        { id: 'o', kind: 'deploy', domainId: 1, codeHash: 'cc'.repeat(32), steps: [{ status: 'waiting' }] },
        { id: 'u', kind: 'upgrade', domainId: 3, codeHash: 'dd'.repeat(32), contractId: CONTRACT, steps: [{ status: 'waiting' }] },
      ],
    } as unknown as DeployService)
    const w = await render('/deploy')
    const policies = w.findAll('[data-slot="journal-policy"]').map((e) => e.text())
    expect(policies[0]).toContain('OWNER_UPGRADEABLE')
    expect(policies[0]).toContain('z1qowner')
    expect(policies[1]).toBe('Policy not recorded')
    const link = w.find('[data-slot="journal-upgrade-link"]')
    expect(link.text()).toBe(`Continue the upgrade of ${CONTRACT}`)
    expect(link.attributes('href')).toBe(`/deploy?upgrade=${CONTRACT}&domain=3`)
    w.unmount()
  })

  it('lists the unfinished deploys on L1 of the page domain', async () => {
    const asked: number[] = []
    vi.mocked(SettlementService.getInstance).mockReturnValue({
      getDomain: async () => ({ status: 0, runtimeConfig: DOMAIN_RUNTIME_CONFIG }),
      getChunkedInputRecords: async (domainId: number) => {
        asked.push(domainId)
        const record = (payloadHash: string, targetContract: unknown) => ({
          payloadHash: { toString: () => payloadHash }, targetContract, receivedCount: 1, chunkCount: 3, isExpired: false, expiresAtHeight: 150,
        })
        return {
          list: [record('ab'.repeat(32), WASM_DEPLOYER), record('cd'.repeat(32), Hash.parse('22'.repeat(32)))],
        }
      },
      getDomains: async () => ({ list: [], count: 0 }),
      getPauseState: async () => null,
      getPeripheryConfig: async () => null,
      getExecutorSet: async () => ({ list: [] }),
      getFeeInfo: async () => null,
      getTimeChallenges: async () => ({ list: [] }),
      getFrontierHeight: async () => 100,
    } as unknown as SettlementService)
    const w = await render('/deploy?domain=2')
    expect(asked).toContain(2)
    expect(w.find('[data-slot="l1-records"]').exists()).toBe(true)
    expect(w.findAll('[data-slot="l1-records"] tbody tr')).toHaveLength(1)
    w.unmount()
  })
})
