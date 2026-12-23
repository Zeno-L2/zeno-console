import { computed, ref } from 'vue'
import { ZenonService } from '../zenon-service'
import {
  DEFAULT_NODE_URL,
  NETWORK_RULES,
  STORAGE_KEY_CHAIN_ID,
  STORAGE_KEY_NETWORK_ID,
  STORAGE_KEY_SELECTED_NODE,
} from '../../config'
import { storageService } from '../storage/storage-service'

// Module-level reactive state, shared across every useNetwork() caller
const isConnected = ref(false)
const currentNode = ref(DEFAULT_NODE_URL)
const isChecking = ref(false)
const error = ref<string | null>(null)
const currentMomentum = ref<number>(0)
const chainId = ref<number>(1)
const networkId = ref<number>(1)
/** The node's chain id; null before a check or after a failure. */
const nodeChainId = ref<number | null>(null)
const rules = computed(() => (nodeChainId.value === null ? null : (NETWORK_RULES[nodeChainId.value] ?? null)))
// True once chainId, networkId and currentNode hold the persisted values
const isInitialized = ref(false)
/** Rises when the node first answers after a failed start. A page opened before that has loaded nothing. */
const lateStarts = ref(0)
let startFailed = false
/** Rises with each pick of a node. Only the last one counts. */
let picks = 0
/** Where a pick that fails goes back to: the node in use before the first of the picks under way. */
let fallback: string | null = null
/** Ends with the last pick, however that went. */
let picking: Promise<unknown> = Promise.resolve()

/** Another node was picked before this pick was over. That one says how it went. */
export class PickReplacedError extends Error {
  constructor() {
    super('Another node was picked meanwhile')
  }
}

/** Takes over what a read of the frontier says: the node answers. */
function answered(momentum: { height: number; chainIdentifier?: unknown }) {
  currentMomentum.value = momentum.height
  nodeChainId.value = typeof momentum.chainIdentifier === 'number' ? momentum.chainIdentifier : null
  isConnected.value = true
  error.value = null
  if (startFailed) lateStarts.value++
  startFailed = false
}

/** Takes over a failed read. The last height and chain stay. */
function unanswered(err: unknown) {
  isConnected.value = false
  error.value = err instanceof Error ? err.message : 'Connection failed'
  if (currentMomentum.value === 0) startFailed = true
}

export function useNetwork() {
  const zenonService = ZenonService.getInstance()

  // Verify connection by making a real API call
  async function checkConnection() {
    isChecking.value = true
    error.value = null

    try {
      await zenonService.ensureInitialized()
      answered(await zenonService.getZenon().ledger.getFrontierMomentum())
    } catch (err) {
      unanswered(err)
      nodeChainId.value = null
      console.error('Failed to check connection:', err)
    } finally {
      // A pick under way ends with more than this check.
      if (fallback === null) isChecking.value = false
    }
  }

  // Change node and persist. Rejects with a PickReplacedError when another pick follows before this one is over.
  function changeNode(nodeUrl: string): Promise<void> {
    const switching = pickNode(nodeUrl)
    picking = switching.catch(() => undefined)
    return switching
  }

  async function pickNode(nodeUrl: string) {
    const pick = ++picks
    fallback ??= zenonService.getNodeUrl()
    isChecking.value = true
    error.value = null

    try {
      await zenonService.changeNode(nodeUrl)
      await checkConnection()
      if (!isConnected.value) {
        // checkConnection() swallows its error but records the reason in
        // error.value, so surface it for the caller to report the failure.
        throw new Error(error.value ?? 'Failed to connect to node')
      }
      // Persist only after the node is proven reachable, so a node that can't
      // connect is never stored and reapplied on next boot.
      await storageService.set(STORAGE_KEY_SELECTED_NODE, nodeUrl)
      // Last: what the node before answered is read again when this changes, and
      // during the switch that read would meet the old node or no connection.
      currentNode.value = nodeUrl
    } catch (err) {
      if (pick !== picks) throw new PickReplacedError()
      isConnected.value = false
      error.value = err instanceof Error ? err.message : 'Failed to change node'
      // The service may have connected to the new (unverified) node before the
      // verification call failed. Restore the previous node so the service and UI
      // don't disagree, and so the next operation doesn't silently reuse the bad
      // node. Best-effort: never mask the original failure.
      if (zenonService.getNodeUrl() !== fallback) {
        try {
          await zenonService.changeNode(fallback)
          if (pick === picks) isConnected.value = zenonService.isConnected()
        } catch {
          // ignore: surfacing the original error is what matters
        }
      }
      throw err
    } finally {
      if (pick === picks) {
        isChecking.value = false
        fallback = null
      }
    }
  }

  // Persist chain/network IDs, then apply them to the SDK and reactive state.
  // Writing first means a failed save (which rejects to the caller) never leaves
  // the live session on un-persisted IDs that would silently revert on reboot.
  async function updateNetworkConfig(newChainId: number, newNetworkId: number) {
    await Promise.all([
      storageService.set(STORAGE_KEY_CHAIN_ID, newChainId),
      storageService.set(STORAGE_KEY_NETWORK_ID, newNetworkId),
    ])
    ZenonService.updateNetworkConfig(newChainId, newNetworkId)
    chainId.value = newChainId
    networkId.value = newNetworkId
  }

  // Load frontier momentum. The poll of useMomentumTick calls this, so
  // isConnected follows a node that goes away and comes back.
  async function loadFrontierMomentum() {
    try {
      await zenonService.ensureInitialized()
      answered(await zenonService.getZenon().ledger.getFrontierMomentum())
    } catch (err) {
      unanswered(err)
      console.error('Failed to load frontier momentum:', err)
    }
  }

  // Initialize network (call on app mount).
  //
  // ZenonService resolves the persisted node + network config from storage
  // before opening its first connection (see applyPersistedConfig), so any data
  // load that races us still connects straight to the saved node, with no
  // default-node round-trip. Here we just trigger the connection and mirror the
  // resolved values into reactive state for the UI.
  async function initialize() {
    await checkConnection()
    // A node picked meanwhile comes first: until that is over, nobody can name the node.
    let pick: Promise<unknown>
    do {
      pick = picking
      await pick
    } while (pick !== picking)
    currentNode.value = zenonService.getNodeUrl()
    chainId.value = zenonService.getChainId()
    networkId.value = zenonService.getNetworkId()
    isInitialized.value = true
  }

  return {
    // State
    isConnected,
    currentNode,
    isChecking,
    error,
    currentMomentum,
    chainId,
    networkId,
    isInitialized,
    nodeChainId,
    rules,
    lateStarts,

    // Methods
    checkConnection,
    changeNode,
    updateNetworkConfig,
    initialize,
    loadFrontierMomentum,
  }
}
