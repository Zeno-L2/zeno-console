<script setup lang="ts">
import { computed } from 'vue'
import { createsDomainInput } from '../core/tx-tracker-service'
import { AccountService } from '../core/account-service'
import { domainOfInput } from '../core/batch-turn'
import { useLiveHead } from '../core/composables/useLiveHead'
import { useNodeRead } from '../core/composables/useNodeRead'
import BatchWait from './BatchWait.vue'

/**
 * Why the batch of a received send is late. The domain comes from the
 * send itself and not from its receipt: a gateway that does not run
 * beside an executor has no receipt before the batch, and an executor
 * that stopped builds none.
 *
 * Without a receipt the send may also be in a batch the gateway has not
 * read, so nothing shows until the gateway has read them all.
 */
const props = defineProps<{ sendHash: string }>()

const domainId = useNodeRead(
  () => props.sendHash,
  async () => {
    const block = await AccountService.getInstance().getBlockByHash(props.sendHash)
    if (!block) return null
    const data = Buffer.from(block.data, 'base64')
    return createsDomainInput(block.toAddress, data) ? domainOfInput(data) : null
  },
  (id) => id === null
)

const head = useLiveHead(domainId)
/** The number of batches the gateway has read; null until it says. */
const batches = computed(() => (head.value ? Number((head.value.latest?.batchId ?? -1n) + 1n) : null))
</script>

<template>
  <BatchWait v-if="domainId !== null && batches !== null" :domain-id="domainId" :batches="batches" />
</template>
