import { ref } from 'vue'
import { DEFAULT_DOMAIN_ID, DEFAULT_GATEWAY_URL, DEFAULT_LOCAL_RUNNER_URL, STORAGE_KEY_SETTINGS } from '../../config'
import { storageService } from '../storage/storage-service'
import { isDomainId, isGatewayUrl, isRunnerUrl } from '../settings-check'

export interface Settings {
  /** The gateway's JSON-RPC endpoint (HTTP or WebSocket). */
  gatewayUrl: string
  /** The Settlement domain the apps work in. */
  domainId: number
  /** Base URL of `zeno-exec serve`, for the deploy page's test panel. */
  localRunnerUrl: string
}

export const DEFAULT_SETTINGS: Settings = {
  gatewayUrl: DEFAULT_GATEWAY_URL,
  domainId: DEFAULT_DOMAIN_ID,
  localRunnerUrl: DEFAULT_LOCAL_RUNNER_URL,
}

// Module-level reactive state, shared across every useSettings() caller
const settings = ref<Settings>({ ...DEFAULT_SETTINGS })
const isLoaded = ref(false)

export function useSettings() {
  async function load() {
    const raw = await storageService.get<unknown>(STORAGE_KEY_SETTINGS)
    const stored = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
    // A stored value counts only when it passes Settings' save check.
    settings.value = {
      gatewayUrl: isGatewayUrl(stored.gatewayUrl) ? stored.gatewayUrl : DEFAULT_SETTINGS.gatewayUrl,
      domainId: isDomainId(stored.domainId) ? stored.domainId : DEFAULT_SETTINGS.domainId,
      localRunnerUrl: isRunnerUrl(stored.localRunnerUrl) ? stored.localRunnerUrl : DEFAULT_SETTINGS.localRunnerUrl,
    }
    isLoaded.value = true
  }

  /** Merges `patch` into the settings and persists them. */
  async function update(patch: Partial<Settings>) {
    settings.value = { ...settings.value, ...patch }
    await storageService.set(STORAGE_KEY_SETTINGS, settings.value)
  }

  async function reset() {
    settings.value = { ...DEFAULT_SETTINGS }
    await storageService.remove(STORAGE_KEY_SETTINGS)
  }

  return { settings, isLoaded, load, update, reset }
}
