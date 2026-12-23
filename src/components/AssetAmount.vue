<script setup lang="ts">
import { computed } from 'vue'
import { addNumberDecimals } from 'znn-typescript-sdk'
import { Address, Amount } from 'nom-ui-vue'
import type { describeAsset } from '@/core'
import { useToken } from '@/core/composables/useToken'

const props = defineProps<{
  /** What `describeAsset` gives: a ZNN or QSR amount, or the base units of another token. */
  asset: ReturnType<typeof describeAsset>
  /** Leave out the token's address, where another column shows it. */
  hideAddress?: boolean
  /** For an amount outside a table, which needs no space to line up with others. */
  inline?: boolean
}>()

const native = computed(() => props.asset.symbol !== undefined)
const token = useToken(computed(() => (!native.value && props.asset.zts.startsWith('zts1') ? props.asset.zts : null)))
const isAmount = computed(() => /^\d+$/.test(props.asset.value))
</script>

<template>
  <Amount
    v-if="native"
    :value="asset.value"
    :symbol="asset.symbol"
    :trailing-zeros="inline ? 'hide' : undefined"
    data-slot="asset-amount"
  />
  <span v-else class="inline-flex flex-wrap items-baseline gap-x-2" data-slot="asset-amount">
    <span v-if="!isAmount">{{ asset.value }}</span>
    <Amount
      v-else-if="token"
      :value="addNumberDecimals(BigInt(asset.value), token.decimals)"
      :decimals="token.decimals"
      :symbol="token.symbol"
      trailing-zeros="hide"
    />
    <span v-else>
      <span class="font-mono tabular-nums">{{ asset.value }}</span> <span class="text-muted-foreground">base units</span>
    </span>
    <!-- Two tokens can have the same symbol. Only the address tells them apart. -->
    <Address v-if="!hideAddress && asset.zts" :address="asset.zts" :start="8" :end="6" />
  </span>
</template>
