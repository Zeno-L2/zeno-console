import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ContractInterface } from 'zeno-client'
import { setTrackerFactory } from './composables/useTxTracker'
import { ContractRegistryService } from './contract-registry-service'
import { DEPLOY_LOOKUP_LIMIT, isRecorded, markRecorded, recordDeploy, recordDeploys } from './deploy-records'
import { STORAGE_KEY_DEPLOY_JOURNALS, journalId } from './deploy-service'
import type { DeployJournal } from './deploy-service'
import { knownInterfaces } from './interface-resolver'
import { keepLoadedInterface } from './loaded-interfaces'
import type { TrackState } from './tx-tracker-service'

const MODULE = 'cc'.repeat(32)
const CONTRACT = 'ab'.repeat(32)
const DEPLOYER = 'z1qxemdeddedxplasmaxxxxxxxxxxxxxxxxsctrp'
const send = (n: number) => n.toString(16).padStart(64, 'a')

const iface = (codeHash = MODULE): ContractInterface => ({ ...(knownInterfaces()[0] as ContractInterface), code_hash: codeHash })

const journal = (n: number, over: Partial<DeployJournal> = {}) =>
  ({
    id: `j${n}`,
    kind: 'deploy',
    domainId: 1,
    deployer: DEPLOYER,
    codeHash: MODULE,
    name: 'poll',
    createdAt: n,
    steps: [
      { id: 'start', kind: 'start', status: 'published', hash: 'ee'.repeat(32) },
      { id: 'finalize', kind: 'finalize', status: 'published', hash: send(n).toUpperCase() },
    ],
    ...over,
  }) as DeployJournal

const store = (...journals: DeployJournal[]) =>
  localStorage.setItem(STORAGE_KEY_DEPLOY_JOURNALS, JSON.stringify(Object.fromEntries(journals.map((j) => [j.id, j]))))
const stored = (id: string): DeployJournal => JSON.parse(localStorage.getItem(STORAGE_KEY_DEPLOY_JOURNALS) as string)[id]
const saved = () => new ContractRegistryService().list()

const checked = (n: number, over: Partial<TrackState> = {}, status = 'SUCCESS') =>
  ({
    sendHash: send(n),
    stage: 'submitted',
    proof: { state: 'verified' },
    receipt: { receipt: { status, contractId: CONTRACT.toUpperCase() } },
    ...over,
  }) as unknown as TrackState

describe('recordDeploy', () => {
  beforeEach(() => localStorage.clear())
  afterEach(() => setTrackerFactory(null))

  it('saves the contract of a checked finalize with the interface loaded for it, once', async () => {
    store(journal(1), journal(2))
    await keepLoadedInterface(iface())
    expect(await recordDeploy(checked(1))).toBe(true)
    expect(await saved()).toMatchObject([
      { contractId: CONTRACT, domainId: 1, name: 'poll', deployer: DEPLOYER, sourceCodeHash: MODULE, iface: { code_hash: MODULE } },
    ])
    expect(stored('j1').deployedId).toBe(CONTRACT)
    expect(stored('j2').deployedId).toBeUndefined()
    expect(await recordDeploy(checked(1))).toBe(false)
  })

  it('saves a contract without an interface when none was loaded, and keeps the name it has', async () => {
    store(journal(1))
    await new ContractRegistryService().add({ contractId: CONTRACT, domainId: 1, name: 'My poll' })
    expect(await recordDeploy(checked(1))).toBe(true)
    expect(await saved()).toMatchObject([{ name: 'My poll', deployer: DEPLOYER }])
    expect((await saved())[0].iface).toBeUndefined()
  })

  it.each<[string, DeployJournal, TrackState]>([
    ['an unchecked receipt', journal(1), checked(1, { proof: { state: 'bound' } })],
    ['no receipt', journal(1), checked(1, { receipt: undefined })],
    ['the send of someone else', journal(1), checked(2)],
    ['an upgrade', journal(1, { kind: 'upgrade' }), checked(1)],
    [
      'a finalize that is not published',
      journal(1, { steps: [{ id: 'finalize', kind: 'finalize', status: 'failed', hash: send(1) }] }),
      checked(1),
    ],
  ])('saves nothing for %s', async (_name, of, state) => {
    store(of)
    expect(await recordDeploy(state)).toBe(false)
    expect(await saved()).toEqual([])
    expect(stored('j1').deployedId).toBeUndefined()
  })

  it('does not look up a deploy again that failed, or that Settlement refused', async () => {
    const [payloadHash, id] = ['ab', journalId(1, DEPLOYER, 'ab')]
    // The second and the fourth are the same module, and the fourth was deployed first.
    const replaced = `${id}:0`
    store(journal(1), journal(2, { id, payloadHash }), journal(3), journal(4, { id: replaced, payloadHash }))
    const refusal = 'Settlement refused this send. It had no effect.'
    const states: Record<string, TrackState> = {
      [send(1)]: checked(1, {}, 'STORAGE_QUOTA_EXCEEDED'),
      [send(2)]: checked(2, { receipt: undefined, proof: undefined, refused: true, error: refusal }),
      [send(3)]: checked(3, { proof: { state: 'bound' } }, 'STORAGE_QUOTA_EXCEEDED'),
      [send(4)]: checked(4, { receipt: undefined, proof: undefined, refused: true, error: refusal }),
    }
    const snapshot = vi.fn(async (hash: string) => states[hash])
    setTrackerFactory(() => ({ snapshot }) as never)
    expect(await recordDeploys(1)).toBe(false)
    expect(await saved()).toEqual([])
    expect(stored('j1').deployedId).toBeNull()
    // This one can be continued on the Deploy page. The one it took the place of cannot.
    expect(stored(id).steps.map((s) => [s.status, s.error])).toEqual([['published', undefined], ['failed', refusal]])
    expect(stored(id).deployedId).toBeUndefined()
    expect(stored(replaced)).toMatchObject({ deployedId: null, steps: [{ status: 'published' }, { status: 'published' }] })
    snapshot.mockClear()
    await recordDeploys(1)
    // The receipt of the third was not checked.
    expect(snapshot.mock.calls).toEqual([[send(3)]])
  })

  it('leaves a contract out that the user removes while its deploy is looked up', async () => {
    store(journal(1))
    const registry = new ContractRegistryService()
    await registry.add({ contractId: CONTRACT, domainId: 1, name: 'poll' })
    const snapshot = async () => {
      await registry.remove(1, CONTRACT)
      return checked(1)
    }
    setTrackerFactory(() => ({ snapshot }) as never)
    expect(await recordDeploys(1)).toBe(false)
    expect(await saved()).toEqual([])
    expect(stored('j1').deployedId).toBe(CONTRACT)
  })

  it('does not bring back a contract that was removed before its deploy was looked up', async () => {
    store(journal(1))
    const registry = new ContractRegistryService()
    await registry.add({ contractId: CONTRACT, domainId: 1, name: 'poll' })
    await registry.remove(1, CONTRACT)
    expect(await recordDeploy(checked(1))).toBe(false)
    expect(await saved()).toEqual([])
    expect(stored('j1').deployedId).toBe(CONTRACT)
    // The same id in another domain is another contract.
    store(journal(2, { domainId: 2 }))
    expect(await recordDeploy(checked(2))).toBe(true)
  })

  it('knows a deploy whose contract was saved, and marks no journal that is gone', async () => {
    store(journal(1))
    expect(await isRecorded('j1')).toBe(false)
    await markRecorded('j1', CONTRACT)
    await markRecorded('gone', CONTRACT)
    expect(await isRecorded('j1')).toBe(true)
    expect(stored('gone')).toBeUndefined()
    expect(await isRecorded('gone')).toBe(false)
  })

  it('leaves a contract alone that is saved with its interface, which an upgrade can have changed', async () => {
    store(journal(1))
    const upgraded = 'dd'.repeat(32)
    await new ContractRegistryService().setInterface(1, CONTRACT, iface(upgraded), upgraded)
    await keepLoadedInterface(iface())
    expect(await recordDeploy(checked(1))).toBe(false)
    expect(await saved()).toMatchObject([{ sourceCodeHash: upgraded, iface: { code_hash: upgraded } }])
    expect(stored('j1').deployedId).toBe(CONTRACT)
  })

  it('looks up the newest deploys of the domain that are not saved, up to the limit', async () => {
    const many = Array.from({ length: DEPLOY_LOOKUP_LIMIT + 1 }, (_, i) => journal(i + 1))
    store(...many, journal(90, { domainId: 2 }), journal(91, { deployedId: CONTRACT }), journal(92, { kind: 'upgrade' }))
    const snapshot = vi.fn(async (hash: string) => (hash === send(4) ? checked(4) : ({ sendHash: hash, stage: 'published' } as TrackState)))
    setTrackerFactory(() => ({ snapshot }) as never)
    expect(await recordDeploys(1)).toBe(true)
    expect(snapshot.mock.calls.map(([hash]) => hash)).toEqual([6, 5, 4, 3, 2].map(send))
    expect(await saved()).toHaveLength(1)

    snapshot.mockClear()
    expect(await recordDeploys(1)).toBe(false)
    expect(snapshot.mock.calls.map(([hash]) => hash)).toEqual([6, 5, 3, 2, 1].map(send))
  })
})
