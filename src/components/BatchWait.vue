<script setup lang="ts">
import { waitText } from '@/core'
import { useBatchWait } from '@/core/composables/useBatchWait'

/** Why a domain's next batch is late, and from when another executor may submit it. */
const props = defineProps<{
  domainId: number
  /** The number of batches known not to hold the input this is about. Nothing shows once Settlement holds more. */
  batches: number
}>()

const wait = useBatchWait(() => props.domainId)
</script>

<template>
  <p v-if="wait && wait.batches <= batches" data-slot="batch-wait">
    Domain {{ domainId }} has waited {{ waitText(wait.waited) }}, for its next batch.
    <template v-if="wait.hold.kind === 'paused'">
      A submit pause holds it back, which ends at momentum {{ wait.hold.until }} at the latest.
    </template>
    <template v-else-if="wait.hold.kind === 'nobody'">
      No executor of an active pillar is registered, so nobody can submit it.
    </template>
    <template v-else-if="wait.hold.kind === 'one'">
      Only one executor of an active pillar is registered, so no other can submit it.
    </template>
    <template v-else-if="wait.hold.kind === 'turn'">
      No fallback delay is set, so only the executor whose turn it is can submit it.
    </template>
    <template v-else-if="wait.hold.left > 0">
      From momentum {{ wait.hold.openAt }}, in {{ waitText(wait.hold.left) }}, any registered executor of an active pillar may submit it, not only the one whose turn it is.
    </template>
    <template v-else>
      Since momentum {{ wait.hold.openAt }} any registered executor of an active pillar may submit it, not only the one whose turn it is.
    </template>
  </p>
</template>
