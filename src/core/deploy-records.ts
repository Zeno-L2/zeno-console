import { newTxTracker } from './composables/useTxTracker'
import { ContractRegistryService } from './contract-registry-service'
import type { RegisteredContract } from './contract-registry-service'
import { STORAGE_KEY_DEPLOY_JOURNALS } from './deploy-service'
import type { DeployJournal } from './deploy-service'
import { InterfaceResolver } from './interface-resolver'
import { storageService } from './storage/storage-service'
import { fieldsChecked } from './tx-tracker-service'
import type { TrackState } from './tx-tracker-service'

/** At most this many deploys are looked up at a time. */
export const DEPLOY_LOOKUP_LIMIT = 5

type Journals = Record<string, DeployJournal>

const readJournals = async (): Promise<Journals> => (await storageService.get<Journals>(STORAGE_KEY_DEPLOY_JOURNALS)) ?? {}

/** Changes a stored journal. One that is not stored is left out. */
async function update(id: string, change: Partial<DeployJournal>): Promise<void> {
  const journals = await readJournals()
  if (journals[id]) await storageService.set(STORAGE_KEY_DEPLOY_JOURNALS, { ...journals, [id]: { ...journals[id], ...change } })
}

/** True once the contract of the deploy was saved. The user can have renamed or removed it since. */
export const isRecorded = async (id: string): Promise<boolean> => (await readJournals())[id]?.deployedId !== undefined

export const markRecorded = (id: string, contractId: string): Promise<void> => update(id, { deployedId: contractId })

/** The published finalize of a deploy whose outcome is not known yet. */
function openFinalize(journal: DeployJournal): string | undefined {
  const last = journal.steps[journal.steps.length - 1]
  if (journal.kind !== 'deploy' || journal.deployedId !== undefined || last.status !== 'published') return undefined
  return last.hash?.toLowerCase()
}

/**
 * Saves the contract of a deploy this browser sent, once `state` holds
 * the checked receipt of its finalize. The Deploy page saves it too,
 * but the receipt comes a batch after the send, and the user can have
 * left that page by then. Gives true when it saved something. A deploy
 * that failed is not looked up again. `before` are the contracts saved
 * when the look-up began: one that is gone since was removed.
 */
export async function recordDeploy(state: TrackState, before: RegisteredContract[] = []): Promise<boolean> {
  const receipt = fieldsChecked(state.proof) ? state.receipt : undefined
  if (!receipt && !state.refused) return false
  const journal = Object.values(await readJournals()).find((j) => openFinalize(j) === state.sendHash.toLowerCase())
  if (!journal) return false
  if (!receipt) {
    // Settlement refused it, so the deploy is unfinished and can be continued.
    const steps = journal.steps.map((s, i) => (i === journal.steps.length - 1 ? { ...s, status: 'failed' as const, error: state.error } : s))
    await update(journal.id, { steps })
    return false
  }
  if (receipt.receipt.status !== 'SUCCESS') {
    await update(journal.id, { deployedId: null })
    return false
  }
  const { domainId, deployer, codeHash } = journal
  const contractId = receipt.receipt.contractId.toLowerCase()
  const registry = ContractRegistryService.getInstance()
  const saved = await registry.get(domainId, contractId)
  const removed = !saved && before.some((c) => c.contractId === contractId)
  // One saved with its interface may run other code by now.
  const missing = !saved?.iface && !removed
  if (missing) {
    const iface = (await InterfaceResolver.getInstance().byCodeHash()).get(codeHash.toLowerCase())
    const name = saved?.name ?? journal.name
    await registry.add({ contractId, domainId, name, deployer, sourceCodeHash: codeHash, iface })
  }
  await markRecorded(journal.id, contractId)
  return missing
}

/** Looks up the deploys to `domainId` whose outcome is not known yet, the newest first, and saves what it finds. */
export async function recordDeploys(domainId: number): Promise<boolean> {
  const before = await ContractRegistryService.getInstance().list(domainId)
  const open = Object.values(await readJournals())
    .filter((j) => j.domainId === domainId && openFinalize(j))
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, DEPLOY_LOOKUP_LIMIT)
  let saved = false
  for (const journal of open) {
    if (await recordDeploy(await newTxTracker().snapshot(openFinalize(journal) as string), before)) saved = true
  }
  return saved
}
