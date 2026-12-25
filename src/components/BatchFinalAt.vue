<script setup lang="ts">
import { useFinalizeHeight } from '@/core'
import FinalAt from './FinalAt.vue'

/** An accepted batch that is not final yet. */
const props = defineProps<{ domainId: number; batchId: bigint }>()

const emit = defineEmits<{ reached: [] }>()

const height = useFinalizeHeight(() => props.domainId, () => props.batchId)
</script>

<template>
  <FinalAt v-if="height !== null" :height="height" @reached="emit('reached')" />
</template>
