import { newTxTracker } from './composables/useTxTracker'
import { ContractRegistryService } from './contract-registry-service'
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

/** The published finalize of a deploy whose contract is not saved yet. */
function openFinalize(journal: DeployJournal): string | undefined {
  const last = journal.steps[journal.steps.length - 1]
  if (journal.kind !== 'deploy' || journal.deployedId || last.status !== 'published') return undefined
  return last.hash?.toLowerCase()
}

/**
 * Saves the contract of a deploy this browser sent, once `state` holds
 * the checked receipt of its finalize. The Deploy page saves it too,
 * but the receipt comes a batch after the send, and the user can have
 * left that page by then. Gives true when it saved something.
 */
export async function recordDeploy(state: TrackState): Promise<boolean> {
  const receipt = state.receipt
  if (!receipt || !fieldsChecked(state.proof) || receipt.receipt.status !== 'SUCCESS') return false
  const journal = Object.values(await readJournals()).find((j) => openFinalize(j) === state.sendHash.toLowerCase())
  if (!journal) return false
  const { domainId, deployer, codeHash } = journal
  const contractId = receipt.receipt.contractId.toLowerCase()
  const registry = ContractRegistryService.getInstance()
  const saved = await registry.get(domainId, contractId)
  // One saved with its interface may run other code by now.
  const missing = !saved?.iface
  if (missing) {
    const iface = (await InterfaceResolver.getInstance().byCodeHash()).get(codeHash.toLowerCase())
    const name = saved?.name ?? journal.name
    await registry.add({ contractId, domainId, name, deployer, sourceCodeHash: codeHash, iface })
  }
  await storageService.set(STORAGE_KEY_DEPLOY_JOURNALS, { ...(await readJournals()), [journal.id]: { ...journal, deployedId: contractId } })
  return missing
}

/** Looks up the deploys to `domainId` whose contract is not saved yet, the newest first, and saves what it finds. */
export async function recordDeploys(domainId: number): Promise<boolean> {
  const open = Object.values(await readJournals())
    .filter((j) => j.domainId === domainId && openFinalize(j))
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, DEPLOY_LOOKUP_LIMIT)
  let saved = false
  for (const journal of open) {
    if (await recordDeploy(await newTxTracker().snapshot(openFinalize(journal) as string))) saved = true
  }
  return saved
}
