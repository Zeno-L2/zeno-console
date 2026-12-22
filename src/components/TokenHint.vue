<script setup lang="ts">
import { computed } from 'vue'
import { QSR_ZTS, TokenStandard, ZNN_ZTS } from 'znn-typescript-sdk'
import { FieldDescription } from 'nom-ui-vue'
import { ZNN_QSR_DECIMALS } from '@/config'
import { useToken } from '@/core/composables/useToken'

/** Names the token of a typed token standard, so the user can tell it is the one they mean. */
const props = defineProps<{ zts: string }>()

/** The typed text while it is a token standard, else null. */
const typed = computed(() => {
  try {
    return TokenStandard.parse(props.zts.trim()).toString()
  } catch {
    return null
  }
})
const NATIVE: Record<string, string> = { [ZNN_ZTS.toString()]: 'ZNN', [QSR_ZTS.toString()]: 'QSR' }
const native = computed(() => (typed.value ? NATIVE[typed.value] : undefined))
const token = useToken(computed(() => (native.value ? null : typed.value)))

const text = computed(() => {
  if (!typed.value) return null
  if (native.value) return `${native.value}, ${ZNN_QSR_DECIMALS} decimals`
  if (token.value) return `${token.value.symbol}, ${token.value.decimals} decimals`
  return token.value === null ? 'The node knows no such token.' : null
})
</script>

<template>
  <FieldDescription v-if="text" data-slot="token-hint">{{ text }}</FieldDescription>
</template>
