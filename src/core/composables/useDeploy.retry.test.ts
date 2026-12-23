import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Zenon } from 'znn-typescript-sdk'
import { AccountService } from '../account-service'
import { journalId } from '../deploy-service'
import type { DeployJournal, DeployPhase, DeployService, ReviewedPlan } from '../deploy-service'
import { SettlementService } from '../settlement-service'
import { DOMAIN_RUNTIME_CONFIG, connectWallet, disconnectWallet } from './call-test-helpers'
import { setDeployService, useDeploy } from './useDeploy'

const MODULE = new File([readFileSync(join(__dirname, '../../../test/fixtures/vault.wasm')) as BlobPart], 'vault.wasm')

describe('a retry', () => {
  /** The journals of the browser, which all its tabs share. */
  let journals: Map<string, DeployJournal>
  let begun: ReviewedPlan[]
  let resumed: DeployJournal[]
  /** How each attempt ends. */
  let phase: DeployPhase
  let price: bigint
  /** What a read waits for, by its name. */
  let before: Record<string, () => Promise<void>>

  beforeEach(async () => {
    Zenon.setChainID(1)
    ;[journals, begun, resumed, phase, price, before] = [new Map(), [], [], 'failed', 100n, {}]
    const read = async <T>(name: string, value: T): Promise<T> => {
      await before[name]?.()
      return value
    }
    vi.spyOn(SettlementService, 'getInstance').mockReturnValue({
      getDomain: () => read('domain', { status: 0, runtimeConfig: DOMAIN_RUNTIME_CONFIG }),
      getPeripheryConfig: () => read('price', { znnPerByteOfPayload: price }),
    } as never)
    vi.spyOn(AccountService, 'getInstance').mockReturnValue(
      Object.assign(Object.create(AccountService.prototype), { getPlasma: () => read('plasma', { currentPlasma: 500_000 }) })
    )
    setDeployService({
      journals: async () => [...journals.values()],
      journal: (id: string) => read('journal', structuredClone(journals.get(id)) ?? null),
      save: async (j: DeployJournal) => void journals.set(j.id, JSON.parse(JSON.stringify(j))),
      remove: async (id: string) => void journals.delete(id),
      preflight: async () => [],
      matches: () => true,
      finishedLate: async () => null,
      rest: async () => ({ made: 0, left: 2, why: 'rest' }),
      begin: async (reviewed: ReviewedPlan) => {
        begun.push(reviewed)
        const steps = [{ id: 'start', kind: 'start', status: 'published', hash: 'aa' }, { id: 'finalize', kind: 'finalize', status: 'failed' }]
        const id = journalId(reviewed.domainId, reviewed.deployer, reviewed.plan.payloadHash.toString())
        const journal = { id, createdAt: begun.length, domainId: reviewed.domainId, steps } as DeployJournal
        journals.set(id, structuredClone(journal))
        return journal
      },
      resume: async (journal: DeployJournal) => (resumed.push(journal), read('resume', phase)),
    } as unknown as DeployService)
    await connectWallet()
  })
  afterEach(async () => {
    useDeploy().reset()
    setDeployService(null)
    await disconnectWallet()
    vi.restoreAllMocks()
  })

  const stored = () => [...journals.values()][0]
  /** A deploy whose last send failed. */
  async function failed() {
    const d = useDeploy()
    d.reset()
    await d.loadModule(MODULE)
    await d.buildPlan(1)
    await d.send()
    expect([d.step.value, d.phase.value, begun.length, resumed.length]).toEqual([4, 'failed', 1, 1])
    return d
  }
  /** Holds the next read of `name`, and gives what lets it go on. */
  function hold(name: string) {
    let go: () => void = () => undefined
    const gate = new Promise<void>((resolve) => (go = resolve))
    before[name] = () => (delete before[name], gate)
    return go
  }

  it('goes on with the same deploy', async () => {
    const d = await failed()
    phase = 'submitted'
    await d.retry()
    expect([d.step.value, begun.length, resumed.length]).toEqual([5, 1, 2])
  })

  it('shows the result of a deploy that another tab has finished, and begins no other', async () => {
    const d = await failed()
    Object.assign(stored().steps[1], { status: 'published', hash: 'ff' })
    await d.retry()
    expect([d.step.value, d.phase.value, d.journal.value?.steps[1].hash]).toEqual([5, 'submitted', 'ff'])
    expect([begun.length, resumed.length]).toEqual([1, 1])
  })

  it('goes on with a deploy that another tab has dropped', async () => {
    const d = await failed()
    journals.clear()
    await d.retry()
    expect([begun.length, resumed.length, resumed[1].steps[0].hash]).toEqual([1, 2, 'aa'])
  })

  it('goes back to the review when another tab has begun the deploy again', async () => {
    const d = await failed()
    stored().createdAt = 99
    await d.retry()
    expect([d.step.value, d.phase.value, resumed.length]).toEqual([3, 'idle', 1])
    expect(d.error.value).toBe('This deploy was begun again in another tab. Check the new plan, then send.')
  })

  it.each(['journal', 'price'])('takes a second press for none while it reads the %s', async (name) => {
    const d = await failed()
    const go = hold(name)
    const first = d.retry()
    expect(d.isRetrying.value).toBe(true)
    await d.retry()
    expect(resumed).toHaveLength(1)
    phase = 'submitted'
    go()
    await first
    expect([d.step.value, begun.length, resumed.length, d.isRetrying.value]).toEqual([5, 1, 2, false])
  })

  it('takes a press for none while the sends are made', async () => {
    const d = await failed()
    const go = hold('resume')
    const first = d.retry()
    await vi.waitFor(() => expect(d.phase.value).toBe('sending'))
    await d.retry()
    go()
    await first
    expect(resumed).toHaveLength(2)
  })

  it.each([100n, 200n])('ends when the user discards the deploy while it reads a price of %s', async (now) => {
    const d = await failed()
    price = now
    const go = hold('price')
    const retried = d.retry()
    await d.discard()
    go()
    await retried
    expect([d.step.value, d.phase.value, d.error.value, resumed.length, journals.size]).toEqual([1, 'idle', null, 1, 0])
  })

  it('keeps the plan for another retry when no new one can be built', async () => {
    const d = await failed()
    const plan = d.reviewed.value
    price = 200n
    before.plasma = async () => {
      throw new Error('The node does not answer.')
    }
    await d.retry()
    expect([d.step.value, d.phase.value, d.error.value]).toEqual([4, 'failed', 'The node does not answer.'])
    expect(d.reviewed.value).toBe(plan)
    before = {}
    await d.retry()
    expect([d.step.value, d.phase.value, d.plan.value?.fee]).toEqual([3, 'idle', (plan?.plan.totalSize ?? 0n) * 200n])
    expect(d.error.value).toMatch(/changed since your review/)
    expect(resumed).toHaveLength(1)
  })
})
