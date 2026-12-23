<script setup lang="ts">
import { computed } from 'vue'
import { l1Caller } from 'zeno-client'
import { Address as L1Address } from 'znn-typescript-sdk'
import { Address } from 'nom-ui-vue'
import { describeAsset } from '../core/labels'
import { useToken } from '../core/composables/useToken'
import { useWalletProvider } from '../core/composables/useWalletProvider'

/**
 * A decoded value. A contract knows a token and an account only as 32
 * bytes, so below such a value stands what it is, where the console can
 * tell. An account's bytes are a hash of its address, so they are
 * compared with those of the sender and of the wallet's account.
 */
const props = defineProps<{
  /** The value as `formatValue` prints it. */
  text: string
  /** The account that sent the call, where it is known. */
  sender?: string
}>()

const wallet = useWalletProvider()
const bytes = computed(() => (/^[0-9a-f]{64}$/.test(props.text) ? props.text : null))

function callerOf(address: string): string | null {
  try {
    return l1Caller(L1Address.parse(address)).toString()
  } catch {
    return null
  }
}
const account = computed(() =>
  bytes.value ? [props.sender, wallet.address.value].find((a) => a && callerOf(a) === bytes.value) : undefined
)

const asset = computed(() => (bytes.value ? describeAsset(bytes.value, null) : null))
const zts = computed(() => (asset.value && !asset.value.symbol && asset.value.zts.startsWith('zts1') ? asset.value.zts : null))
const token = useToken(zts)
const symbol = computed(() => asset.value?.symbol ?? token.value?.symbol)
</script>

<template>
  <span class="block">
    <span class="font-mono tabular-nums break-all">{{ text }}</span>
    <span
      v-if="account || symbol"
      class="mt-1 flex flex-wrap items-center gap-x-1 text-xs text-muted-foreground"
      data-slot="value-meaning"
    >
      <template v-if="account">Account <Address :address="account" /></template>
      <template v-else>
        Token <span class="text-foreground">{{ symbol }}</span>
        <Address v-if="zts" :address="zts" :start="8" :end="6" />
      </template>
    </span>
  </span>
</template>
