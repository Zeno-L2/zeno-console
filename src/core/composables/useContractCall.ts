import { computed, ref, shallowRef } from 'vue'
import type { Ref } from 'vue'
import { Hash, ZNN_ZTS, settlement } from 'znn-typescript-sdk'
import { interfaceEncoderFor } from 'zeno-client'
import type { ContractFeatures, ContractInterface, SimulateResult, TagName } from 'zeno-client'
import { readDeposit } from '../deposit'
import { limitsOf } from '../domain-limits'
import { GatewayService } from '../gateway-service'
import { InterfaceResolver } from '../interface-resolver'
import { describeSimulation } from '../receipt'
import { parseArgs } from '../arg-parser'
import type { ReceiptDetails } from '../receipt'
import { SettlementWriteService } from '../settlement-write-service'
import { loadWallet } from '../wallet-loader'
import { useDomains } from './useDomains'
import { useWalletProvider } from './useWalletProvider'

/** The address a read is simulated from when no wallet is connected. */
const ANONYMOUS_SENDER = 'z1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsggv2f'

/** Margin added to a simulated gas figure when suggesting a limit. */
const GAS_MARGIN_PERCENT = 125n

export const DEFAULT_PLASMA_LIMIT = '10000000'

export interface CallContext {
  domainId: Ref<number>
  contractId: Ref<string>
  iface: Ref<ContractInterface | null>
  features: Ref<ContractFeatures | null>
  tag: Ref<TagName>
}

/** The form's values at the click, kept across the sends' awaits. */
interface CallInputs {
  domainId: number
  contractId: string
  payload: Uint8Array
  plasmaLimit: bigint
  canDeposit: boolean
  depositEnabled: boolean
  depositToken: string
  depositAmount: string
}

const fromHex = (hex: string) => Uint8Array.from(Buffer.from(hex, 'hex'))

/** Everything but the plasma limit that decides what a call does, as one text to compare. */
const outcomeKey = (inputs: CallInputs, sender: string) =>
  JSON.stringify([
    sender,
    inputs.domainId,
    inputs.contractId,
    Buffer.from(inputs.payload).toString('hex'),
    inputs.canDeposit && inputs.depositEnabled ? [inputs.depositToken.trim(), inputs.depositAmount.trim()] : null,
  ])

/** Encodes, simulates and sends calls to one contract. */
export function useContractCall(ctx: CallContext) {
  const wallet = useWalletProvider()
  const writer = SettlementWriteService.getInstance()

  const methodName = ref('')
  const argTexts = ref<string[]>([])
  const rawPayload = ref('')
  const plasmaLimit = ref(DEFAULT_PLASMA_LIMIT)
  const depositEnabled = ref(false)
  const depositToken = ref(ZNN_ZTS.toString())
  const depositAmount = ref('')

  const simulation = ref<SimulateResult | null>(null)
  // shallow: Value is a recursive type that deep ref unwrapping cannot type
  const details = shallowRef<ReceiptDetails | null>(null)
  /** The tag that answered the last simulation. */
  const simulatedAt = ref<TagName>('latest')
  /** What the last simulation ran with. */
  const simulatedWith = ref<{ key: string; plasmaLimit: bigint } | null>(null)
  const isSimulating = ref(false)
  const isSending = ref(false)
  const error = ref<string | null>(null)
  const sentHash = ref<string | null>(null)

  const hasInterface = computed(() => ctx.iface.value !== null)
  const method = computed(() => ctx.iface.value?.methods.find((m) => m.name === methodName.value) ?? null)
  const methodParams = computed(() => method.value?.inputs ?? [])
  const isReadMethod = computed(() => method.value?.readonly === true)
  const canDeposit = computed(() => ctx.features.value?.payableCalls === true && (method.value ? method.value.payable !== false : true))

  function selectMethod(name: string) {
    methodName.value = name
    argTexts.value = (ctx.iface.value?.methods.find((m) => m.name === name)?.inputs ?? []).map(() => '')
    simulation.value = null
    details.value = null
    sentHash.value = null
  }

  const args = computed(() => parseArgs(methodParams.value, argTexts.value))

  const { domains } = useDomains()
  const limits = computed(() => limitsOf(domains.value, ctx.domainId.value))

  /** The payload bytes, or the reason there are none yet. */
  const payload = computed<{ bytes: Uint8Array | null; problem: string | null }>(() => {
    let bytes: Uint8Array
    if (hasInterface.value) {
      if (!method.value) return { bytes: null, problem: 'Choose a method.' }
      if (!args.value.values) return { bytes: null, problem: 'Fix the arguments first.' }
      try {
        // The client's `prepareCall` stops at the default limit, which the domain's own can exceed.
        const iface = ctx.iface.value as ContractInterface
        bytes = interfaceEncoderFor(iface.encoding).encodeCall(iface, method.value.name, args.value.values)
      } catch (err) {
        return { bytes: null, problem: err instanceof Error ? err.message : 'The payload could not be encoded.' }
      }
    } else {
      const hex = rawPayload.value.trim().replace(/^0x/i, '')
      if (!/^([0-9a-fA-F]{2})*$/.test(hex)) return { bytes: null, problem: 'Enter the payload as hex.' }
      bytes = fromHex(hex)
    }
    const { maxCallPayload } = limits.value
    if (bytes.length > maxCallPayload) {
      return { bytes: null, problem: `The payload is ${bytes.length} bytes, above MaxCallPayload ${maxCallPayload}.` }
    }
    return { bytes, problem: null }
  })

  const payloadSize = computed(() => payload.value.bytes?.length ?? 0)

  const plasma = computed<{ value: bigint | null; problem: string | null }>(() => {
    const text = plasmaLimit.value.trim()
    if (!/^\d+$/.test(text)) return { value: null, problem: 'Enter the plasma limit as a whole number.' }
    const value = BigInt(text)
    const { maxInputGas } = limits.value
    if (value > maxInputGas) return { value: null, problem: `The plasma limit is above MaxInputGas ${maxInputGas}.` }
    return { value, problem: null }
  })

  /** The deposit in base units, or null when the form showed none. */
  const deposit = async (inputs: CallInputs) =>
    inputs.canDeposit && inputs.depositEnabled ? readDeposit(inputs.domainId, inputs.depositToken, inputs.depositAmount) : null

  /** The form's values now, kept by the send or simulation. */
  function capture(bytes: Uint8Array, plasmaLimit: bigint): CallInputs {
    return {
      domainId: ctx.domainId.value,
      contractId: ctx.contractId.value,
      payload: bytes,
      plasmaLimit,
      canDeposit: canDeposit.value,
      depositEnabled: depositEnabled.value,
      depositToken: depositToken.value,
      depositAmount: depositAmount.value,
    }
  }

  /** The L1 plasma the send needs, from the size of its calldata. */
  const l1Plasma = computed(() => {
    if (!payload.value.bytes || plasma.value.value === null) return null
    try {
      const template = writer.callL2(ctx.domainId.value, Hash.parse(ctx.contractId.value), plasma.value.value, payload.value.bytes)
      return settlement.sendPlasma(template.data.length)
    } catch {
      return null
    }
  })

  const sender = computed(() => wallet.address.value ?? ANONYMOUS_SENDER)

  /**
   * The form no longer holds what the simulation on screen ran with. A new
   * plasma limit counts only when it can change the outcome: it is below
   * the gas used, or the simulation ran out of gas.
   */
  const isOutdated = computed(() => {
    const ran = simulatedWith.value
    if (simulation.value === null || ran === null) return false
    const limit = plasma.value.value
    if (!payload.value.bytes || limit === null) return true
    if (outcomeKey(capture(payload.value.bytes, limit), sender.value) !== ran.key) return true
    return simulation.value.status === 'OUT_OF_GAS' ? limit !== ran.plasmaLimit : limit < simulation.value.gasUsed
  })

  const suggestedPlasma = computed(() => {
    const gas = simulation.value?.gasUsed
    if (gas === undefined || gas <= 0n || isOutdated.value) return null
    const suggested = (gas * GAS_MARGIN_PERCENT + 99n) / 100n
    return suggested > limits.value.maxInputGas ? limits.value.maxInputGas : suggested
  })

  function applySuggestedPlasma() {
    if (suggestedPlasma.value !== null) plasmaLimit.value = suggestedPlasma.value.toString()
  }

  const canSimulate = computed(() => payload.value.bytes !== null && plasma.value.value !== null)

  /** Simulates the call at the selected tag. A remote gateway answers `pending` from `latest`. */
  async function simulate() {
    error.value = null
    if (!payload.value.bytes || plasma.value.value === null) {
      error.value = payload.value.problem ?? plasma.value.problem
      return
    }
    const inputs = capture(payload.value.bytes, plasma.value.value)
    const from = sender.value
    isSimulating.value = true
    try {
      const dep = await deposit(inputs)
      const service = GatewayService.getInstance()
      const client = await service.client()
      const { value, tag } = await service.withTagFallback(ctx.tag.value, (t) =>
        client.simulate(
          inputs.domainId,
          {
            kind: 'CallL2',
            sender: from,
            targetContract: inputs.contractId,
            payload: Buffer.from(inputs.payload).toString('hex'),
            deposit: dep ? { asset: dep.token.toString(), amount: dep.amount.toString() } : undefined,
            plasmaLimit: inputs.plasmaLimit,
          },
          t
        )
      )
      simulation.value = value
      simulatedWith.value = { key: outcomeKey(inputs, from), plasmaLimit: inputs.plasmaLimit }
      simulatedAt.value = tag as TagName
      details.value = describeSimulation(value, ctx.iface.value, Buffer.from(inputs.payload).toString('hex'))
    } catch (err) {
      simulation.value = null
      details.value = null
      error.value = err instanceof Error ? err.message : 'The simulation failed.'
    } finally {
      isSimulating.value = false
    }
  }

  /**
   * Previews the call, then asks the wallet to sign it. A simulated
   * revert does not stop the send. At Finalized, the call is sent only
   * while the latest tag runs the code its interface is for; an
   * upgrade that has reached `pending` but not `latest` is not seen.
   */
  async function send() {
    error.value = null
    sentHash.value = null
    const signer = wallet.address.value
    if (signer === null) {
      error.value = 'Connect a wallet first.'
      return
    }
    if (!payload.value.bytes || plasma.value.value === null) {
      error.value = payload.value.problem ?? plasma.value.problem
      return
    }
    const inputs = capture(payload.value.bytes, plasma.value.value)
    const tag = ctx.tag.value
    const encodedWith = ctx.iface.value
    isSending.value = true
    try {
      if (tag === 'finalized' && encodedWith !== null) {
        const latest = await InterfaceResolver.getInstance().readCodeHash(inputs.domainId, inputs.contractId)
        if (latest === null) {
          throw new Error(
            'The console could not check the code the contract runs at the latest tag, so it does not send a call encoded at Finalized. Try again, or switch the tag to Latest.'
          )
        }
        if (latest.toLowerCase() !== encodedWith.code_hash.toLowerCase()) {
          throw new Error(
            'The contract runs other code at the latest tag than the interface this call was encoded with, so the console does not send it. Switch the tag to Latest, or send once Finalized shows the same code.'
          )
        }
      }
      const dep = await deposit(inputs)
      const template = writer.callL2(
        inputs.domainId,
        Hash.parse(inputs.contractId),
        inputs.plasmaLimit,
        inputs.payload,
        dep ?? undefined
      )
      // The reads before the wallet is asked take a while.
      const published = await (await loadWallet()).send(template, signer, () => wallet.requireAccount(signer))
      const hash = (published as { hash?: unknown } | null)?.hash
      sentHash.value = typeof hash === 'string' ? hash : null
    } catch (err) {
      error.value = err instanceof Error ? err.message : 'The send failed.'
    } finally {
      isSending.value = false
    }
  }

  return {
    methodName,
    argTexts,
    rawPayload,
    plasmaLimit,
    depositEnabled,
    depositToken,
    depositAmount,
    hasInterface,
    method,
    methodParams,
    isReadMethod,
    canDeposit,
    args,
    payload,
    payloadSize,
    plasma,
    l1Plasma,
    suggestedPlasma,
    simulation,
    details,
    simulatedAt,
    isOutdated,
    limits,
    isSimulating,
    isSending,
    error,
    sentHash,
    canSimulate,
    selectMethod,
    applySuggestedPlasma,
    simulate,
    send,
  }
}
