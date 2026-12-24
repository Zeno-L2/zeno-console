<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useMomentumTick, useNetwork, waitText } from '@/core'

const props = defineProps<{
  /** The momentum height at which the batch is final. */
  height: number
  /** Leaves out the words, for a place with a label of its own. */
  plain?: boolean
}>()

/** Once, when the frontier is at that height: a page that shows the batch as it was reads it again. */
const emit = defineEmits<{ reached: [] }>()

const { currentMomentum, nodeChainId } = useNetwork()
// Keeps the frontier read while this shows.
useMomentumTick(() => undefined)

// The chain the height belongs to. A node picked later can be of
// another network, whose frontier says nothing about this wait.
const chain = ref<number | null>(null)
watch(
  [() => props.height, nodeChainId],
  ([height, id], [before]) => {
    if (height !== before || chain.value === null) chain.value = id
  },
  { immediate: true }
)

/** The momentums to go; null while the console does not know the chain's frontier. */
const left = computed(() =>
  chain.value === null || nodeChainId.value !== chain.value ? null : props.height - currentMomentum.value
)
watch(
  () => left.value !== null && left.value <= 0,
  (reached) => {
    if (reached) emit('reached')
  },
  { immediate: true }
)
</script>

<template>
  <span data-slot="final-at">
    <template v-if="!plain">Final at momentum </template>
    <span class="font-mono tabular-nums">{{ height }}</span><template v-if="left !== null && left > 0">, in {{ waitText(left) }}</template>
  </span>
</template>
