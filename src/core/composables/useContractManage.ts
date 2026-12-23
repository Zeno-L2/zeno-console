import { computed, ref } from 'vue'
import type { Ref } from 'vue'
import { Address, Hash, ZNN_ZTS } from 'znn-typescript-sdk'
import type { TokenStandard } from 'znn-typescript-sdk'
import type { ContractFeatures, ContractView } from 'zeno-client'
import { verificationState } from '../verification'
import type { Check } from '../verification'
import { readDeposit } from '../deposit'
import { limitsOf } from '../domain-limits'
import { SettlementService } from '../settlement-service'
import { SettlementWriteService } from '../settlement-write-service'
import { loadWallet } from '../wallet-loader'
import { useDomains } from './useDomains'
import { useWalletProvider } from './useWalletProvider'

const ZERO_ADDRESS = 'z1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsggv2f'

export interface ManageContext {
  domainId: Ref<number>
  contractId: Ref<string>
  view: Ref<ContractView | null>
  /** The view's check; null when the view has not been checked. */
  check: Ref<Check | null>
  features: Ref<ContractFeatures | null>
  /** Asked before the wallet is. False holds the deposit back. */
  beforeDeposit?: (deposit: DepositRequest) => Promise<boolean>
}

/** A deposit without a call, with its amount in base units. */
export interface DepositRequest {
  domainId: number
  contractId: string
  /** The account that sends it. The outcome can depend on it. */
  sender: string
  token: TokenStandard
  amount: bigint
  plasmaLimit: bigint
}

/** Ends a send that was held back. It is no error to show. */
class HeldBack extends Error {}

/** The contract's own actions: deposit, buy storage, change owner and upgrade. */
export function useContractManage(ctx: ManageContext) {
  const wallet = useWalletProvider()
  const writer = SettlementWriteService.getInstance()
  const { domains } = useDomains()

  const isSending = ref(false)
  const error = ref<string | null>(null)
  const lastHash = ref<string | null>(null)

  const ownerMatches = computed(
    () => ctx.view.value?.owner != null && ctx.view.value.owner === wallet.address.value
  )
  const checked = computed(() => verificationState({ check: ctx.check.value }) === 'verified')
  /** The connected account owns the contract in a checked view. */
  const isOwner = computed(() => checked.value && ownerMatches.value)
  /** The connected account owns the contract in an unchecked view. */
  const ownerUnchecked = computed(() => !checked.value && ownerMatches.value)
  const flag = (name: keyof ContractFeatures) => ctx.features.value?.[name] === true

  /** What the Manage tab offers. An action whose flag is unset is hidden. */
  const available = computed(() => ({
    deposit: flag('deposits'),
    buyStorage: flag('storageQuota'),
    ownership: flag('ownershipTransfer') && isOwner.value,
    upgrade: flag('upgrade') && ctx.view.value?.upgradePolicy === 'OWNER_UPGRADEABLE' && isOwner.value,
  }))

  /** The domain and contract of the click, so a route change during an await cannot redirect the send. */
  const captured = () => ({ domainId: ctx.domainId.value, contractId: ctx.contractId.value })

  async function run(build: () => Promise<ReturnType<typeof writer.buyStorage>>, signal?: AbortSignal) {
    error.value = null
    lastHash.value = null
    const signer = wallet.address.value
    if (signer === null) {
      error.value = 'Connect a wallet first.'
      return
    }
    isSending.value = true
    try {
      const published = await (await loadWallet()).send(await build(), signer, () => {
        // The reads before this take a while. The wallet signs with the account it is on by now.
        signal?.throwIfAborted()
        if (wallet.address.value !== signer) throw new Error('The wallet switched to another account, so nothing was sent.')
      })
      const hash = (published as { hash?: unknown } | null)?.hash
      lastHash.value = typeof hash === 'string' ? hash : null
    } catch (err) {
      if (err instanceof HeldBack) return
      error.value = err instanceof Error ? err.message : 'The send failed.'
    } finally {
      isSending.value = false
    }
  }

  /**
   * A ZTS deposit with no payload. `amount` is typed in the token's own
   * units. With `anyway`, `beforeDeposit` is not asked. Nothing is sent
   * once `signal` is aborted.
   */
  function deposit(token: string, amount: string, plasmaLimit: bigint, anyway = false, signal?: AbortSignal) {
    const sender = wallet.address.value as string // Without one, `run` stops.
    const { domainId, contractId } = captured()
    return run(async () => {
      const { maxInputGas } = limitsOf(domains.value, domainId)
      if (plasmaLimit > maxInputGas) throw new Error(`The plasma limit is above MaxInputGas ${maxInputGas}.`)
      const typed = await readDeposit(domainId, token, amount)
      const asks = anyway ? undefined : ctx.beforeDeposit
      if (asks && !(await asks({ domainId, contractId, sender, ...typed, plasmaLimit }))) throw new HeldBack()
      return writer.deposit(domainId, Hash.parse(contractId), plasmaLimit, typed.token, typed.amount)
    }, signal)
  }

  /** The fee for `bytes` of storage, or null when the price is unset. */
  async function storageFee(bytes: bigint): Promise<bigint | null> {
    const prices = await SettlementService.getInstance().getPeripheryConfig()
    return prices ? bytes * prices.znnPerByteOfState : null
  }

  function buyStorage(bytes: bigint) {
    const { domainId, contractId } = captured()
    return run(async () => {
      if (bytes < 1n) throw new Error('Buy at least one byte.')
      const prices = await SettlementService.getInstance().getPeripheryConfig()
      if (!prices) throw new Error('The state price is not set yet, so Settlement rejects storage purchases.')
      return writer.buyStorage(domainId, Hash.parse(contractId), bytes, prices.znnPerByteOfState)
    })
  }

  function transferOwnership(newOwner: string) {
    const { domainId, contractId } = captured()
    return run(async () => {
      const owner = Address.parse(newOwner.trim())
      return writer.transferOwnership(domainId, Hash.parse(contractId), owner)
    })
  }

  /** Transfers ownership to the zero address. It is permanent. */
  function renounceOwnership() {
    return transferOwnership(ZERO_ADDRESS)
  }

  return { isOwner, ownerUnchecked, available, isSending, error, lastHash, deposit, buyStorage, storageFee, transferOwnership, renounceOwnership, ZNN: ZNN_ZTS.toString() }
}
