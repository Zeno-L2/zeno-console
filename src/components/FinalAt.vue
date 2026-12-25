<script setup lang="ts">
import { computed, watch } from 'vue'
import { useMomentumTick, useNetwork, waitText } from '@/core'
import { useSameNetwork } from '@/core/composables/useSameNetwork'

const props = defineProps<{
  /** The momentum height at which the batch is final. */
  height: number
  /** Leaves out the words, for a place with a label of its own. */
  plain?: boolean
}>()

/**
 * With each momentum from that height on, for as long as this shows: a
 * page that shows the batch as it was reads it again, until a read
 * succeeds.
 */
const emit = defineEmits<{ reached: [] }>()

const { currentMomentum } = useNetwork()
// Keeps the frontier read while this shows.
useMomentumTick(() => undefined)

// The frontier of another network says nothing about this wait.
const sameNetwork = useSameNetwork(() => props.height)

/** The momentums to go; null while the console does not know the chain's frontier. */
const left = computed(() => (sameNetwork.value ? props.height - currentMomentum.value : null))
watch(
  () => (left.value !== null && left.value <= 0 ? currentMomentum.value : null),
  (at) => {
    if (at !== null) emit('reached')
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
