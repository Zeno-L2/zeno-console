import { ref } from 'vue'
import type { Ref } from 'vue'
import { DomainInconsistentError, NotFoundError, UnknownDomainError } from 'zeno-client'
import type { BatchInput, BatchResult } from 'zeno-client'
import type { SettlementBatch } from 'znn-typescript-sdk'
import { GatewayService } from '../gateway-service'
import { SettlementService } from '../settlement-service'
import { isFailedCheck } from '../verification'

/** The gateway's batch and the client's check of its commitments. */
export interface GatewayBatch {
  domainId: number
  batchId: bigint
  preStateRoot: string
  postStateRoot: string
  receiptRoot: string
  outboxRoot: string
  daHash: string
  /** The gateway's input range and list, never checked. */
  firstInputSeq: bigint
  lastInputSeq: bigint
  inputs: BatchInput[]
  check: { rootChecked: boolean }
}

/** The client's answer as a GatewayBatch: commitments, range, check. */
function gatewayBatchOf(result: BatchResult): GatewayBatch {
  if ('unverified' in result) {
    const { domainId, batchId, preStateRoot, postStateRoot, receiptRoot, outboxRoot, daHash } = result.unverified
    const { firstInputSeq, lastInputSeq, inputs } = result.unverified
    return {
      domainId, batchId, preStateRoot, postStateRoot, receiptRoot, outboxRoot, daHash,
      firstInputSeq, lastInputSeq, inputs, check: { rootChecked: result.check.rootChecked },
    }
  }
  const { domainId, batchId, preStateRoot, postStateRoot, receiptRoot, outboxRoot, daHash, unproven } = result
  return {
    domainId, batchId, preStateRoot, postStateRoot, receiptRoot, outboxRoot, daHash,
    firstInputSeq: unproven.firstInputSeq, lastInputSeq: unproven.lastInputSeq, inputs: unproven.inputs,
    check: { rootChecked: result.check.rootChecked },
  }
}

/** One batch from both layers: Settlement's record and the gateway's roots and inputs. */
export function useBatch(domainId: Ref<number>, batchId: Ref<bigint>) {
  const l1 = ref<SettlementBatch | null>(null)
  const l2 = ref<GatewayBatch | null>(null)
  /** The gateway answered NotFoundError. */
  const l2Missing = ref(false)
  const failedCheck = ref(false)
  /** The text of a DomainInconsistentError, kept beside the data loaded before it. */
  const inconsistent = ref<string | null>(null)
  /** The gateway does not serve the domain, or cannot be reached for it. */
  const l2Error = ref<string | null>(null)
  const isLoading = ref(false)
  const error = ref<string | null>(null)
  // Only the latest load may write state.
  let requestId = 0

  // The pair the refs hold. A different pair drops them, a reload of the same pair keeps them.
  let loaded: string | null = null

  function clearErrors() {
    error.value = null
    inconsistent.value = null
    l2Error.value = null
    failedCheck.value = false
  }

  async function load() {
    const id = ++requestId
    const domain = domainId.value
    const batch = batchId.value
    const key = `${domain}/${batch}`
    if (key !== loaded) {
      l1.value = null
      l2.value = null
      l2Missing.value = false
      clearErrors()
      loaded = key
    }
    isLoading.value = true
    // Settle the layers apart so a gateway failure leaves the Settlement record.
    const [layer1, layer2] = await Promise.allSettled([
      SettlementService.getInstance().getBatch(domain, batch),
      GatewayService.getInstance()
        .client()
        .then((client) => client.getBatch(domain, batch)),
    ])
    if (id !== requestId) return
    // Only now: an alert that went and came back with each reload would be read out again.
    clearErrors()
    if (layer1.status === 'fulfilled') l1.value = layer1.value
    else error.value = layer1.reason instanceof Error ? layer1.reason.message : 'The batch could not be read.'
    if (layer2.status === 'fulfilled') {
      l2.value = gatewayBatchOf(layer2.value)
      l2Missing.value = false
    } else {
      const err = layer2.reason
      if (err instanceof NotFoundError) {
        l2.value = null
        l2Missing.value = true
      } else if (err instanceof DomainInconsistentError) inconsistent.value = err.message
      else if (err instanceof UnknownDomainError) l2Error.value = `This gateway does not serve domain ${domain}`
      else {
        failedCheck.value = isFailedCheck(err)
        if (!error.value) error.value = err instanceof Error ? err.message : 'The batch could not be read.'
      }
    }
    isLoading.value = false
  }

  return { l1, l2, l2Missing, failedCheck, inconsistent, l2Error, isLoading, error, load }
}
