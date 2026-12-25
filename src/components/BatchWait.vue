<script setup lang="ts">
import { waitText } from '@/core'
import { useBatchWait } from '@/core/composables/useBatchWait'

/** Why a domain's next batch is late, and from when another executor may submit it. */
const props = defineProps<{ domainId: number }>()

const wait = useBatchWait(() => props.domainId)
</script>

<template>
  <p v-if="wait" data-slot="batch-wait">
    Domain {{ domainId }} has waited {{ waitText(wait.waited) }}, for its next batch.
    <template v-if="wait.untilOpen !== null && wait.untilOpen > 0">
      From momentum {{ wait.openAt }}, in {{ waitText(wait.untilOpen) }}, any registered executor may submit it, not only the one whose turn it is.
    </template>
    <template v-else-if="wait.untilOpen !== null">
      Since momentum {{ wait.openAt }} any registered executor may submit it, not only the one whose turn it is.
    </template>
    <template v-else-if="wait.executors === 1">Only one executor is registered, so no other can submit it.</template>
  </p>
</template>
