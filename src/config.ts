/**
 * Defaults and storage keys shared by the console and the explorer.
 * Prefer importing from here over hardcoding magic values.
 */

// --- Endpoint defaults: a local go-zenon devnet and a local gateway ---
export const DEFAULT_NODE_URL = 'ws://localhost:35998'
export const DEFAULT_GATEWAY_URL = 'http://127.0.0.1:35999'
export const DEFAULT_DOMAIN_ID = 1
export const DEFAULT_LOCAL_RUNNER_URL = 'http://127.0.0.1:8547'

// --- Storage keys ---
export const STORAGE_KEY_SELECTED_NODE = 'zeno-selected-node'
export const STORAGE_KEY_CUSTOM_NODES = 'zeno-custom-nodes'
export const STORAGE_KEY_CHAIN_ID = 'zeno-chain-id'
export const STORAGE_KEY_NETWORK_ID = 'zeno-network-id'
export const STORAGE_KEY_SETTINGS = 'zeno-settings'
export const STORAGE_KEY_WALLET_CONNECTED = 'zeno-wallet-connected'
export const STORAGE_KEY_SIDEBAR_COLLAPSED = 'zeno-sidebar-collapsed'

/** Built-in node URLs offered in the network selector. */
export const DEFAULT_NODES: string[] = [DEFAULT_NODE_URL]

/**
 * Websocket connect timeout (ms) for node switches. The SDK defaults to 30s,
 * which leaves the UI hanging that long on an unreachable node before reporting
 * failure.
 */
export const CONNECT_TIMEOUT_MS = 8000

// --- Momentum / block timing ---
/** Target time between momentums, in seconds. */
export const BLOCK_TIME_SECONDS = 10

// --- Settlement's build-time rules ---
/** Settlement's build-time rules on a network the console knows. */
export interface NetworkRules {
  /** go-zenon types.NetworkAdmin: sole sender of an admin method. */
  administrator: string
  /** go-zenon FallbackDelayMin and FallbackDelayMax (bounds of T). */
  fallbackDelayMin: bigint
  fallbackDelayMax: bigint
  /** go-zenon PauseCooldown: momentums a scope waits after a pause. */
  pauseCooldown: number
  /** go-zenon WithdrawalDelayMin: the shortest withdrawal delay. */
  withdrawalDelayMin: bigint
  /** go-zenon MinRuntimeUpgradeDelay: shortest upgrade delay. */
  minRuntimeUpgradeDelay: bigint
  /** go-zenon FeeEpochMomentums: how long one executor's turn lasts. */
  feeEpochMomentums: number
}

/**
 * Keyed by the chain identifier the node's frontier momentum carries.
 * Chain 1 is a mainnet build. Chain 69 is the docker devnet's genesis
 * chain, run on a `devnet` build of go-zenon, whose administrator is
 * the devnet address; the mapping is a convention of this table.
 */
export const NETWORK_RULES: Readonly<Record<number, NetworkRules>> = {
  1: {
    administrator: 'z1qqvwzz2xq7q5gwk6uhcddgrpxlfcyzc8rsu82s',
    fallbackDelayMin: 60n,
    fallbackDelayMax: 2160n,
    pauseCooldown: 8640,
    withdrawalDelayMin: 8640n,
    minRuntimeUpgradeDelay: 17280n,
    feeEpochMomentums: 8640,
  },
  69: {
    administrator: 'z1qq6eg8n43g032hanpsfp02qcdmv7zfj3y2lt5d',
    fallbackDelayMin: 6n,
    fallbackDelayMax: 15n,
    pauseCooldown: 60,
    withdrawalDelayMin: 30n,
    minRuntimeUpgradeDelay: 60n,
    feeEpochMomentums: 60,
  },
}

// --- Pagination ---
export const DEFAULT_PAGE_SIZE = 25

// --- Tokens ---
/** Decimals shared by ZNN and QSR. */
export const ZNN_QSR_DECIMALS = 8
