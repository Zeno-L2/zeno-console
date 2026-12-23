<script setup lang="ts">
import { computed } from 'vue'
import { Alert, AlertDescription, AlertTitle } from 'nom-ui-vue'
import { TriangleAlertIcon } from '@lucide/vue'
import { useNetwork } from '@/core'
import { useWalletProvider } from '@/core/composables/useWalletProvider'

const wallet = useWalletProvider()
const network = useNetwork()

/**
 * The wallet signs for another chain than the console is set to, or than
 * its node is on, which is what a send meets. Another node alone does not
 * make another network.
 */
const otherChain = computed(() => {
  const [signs, serves] = [wallet.walletChainId.value, network.nodeChainId.value]
  return wallet.mismatch.value.chainMismatch || (signs !== null && serves !== null && signs !== serves)
})
const show = computed(() => wallet.isConnected.value && (otherChain.value || wallet.mismatch.value.nodeMismatch))
</script>

<template>
  <Alert v-if="show" :variant="otherChain ? 'destructive' : 'warning'" data-slot="network-mismatch">
    <TriangleAlertIcon />
    <div>
      <AlertTitle>{{ otherChain ? 'The wallet is on a different network' : 'The wallet uses another node' }}</AlertTitle>
      <AlertDescription>
        <p v-if="wallet.mismatch.value.chainMismatch">
          The wallet signs for chain id
          <span class="font-mono tabular-nums">{{ wallet.walletChainId.value }}</span>, but the
          console is set to
          <span class="font-mono tabular-nums">{{ network.chainId.value }}</span>.
          <template v-if="network.nodeChainId.value === wallet.walletChainId.value">
            Your node is on the wallet's chain, so set the console to it: open Select node in the top bar and
            change the chain id.
          </template>
          <template v-else-if="network.nodeChainId.value === network.chainId.value">
            Your node is on the console's chain, so switch the wallet.
          </template>
        </p>
        <p v-else-if="otherChain">
          The wallet signs for chain id
          <span class="font-mono tabular-nums">{{ wallet.walletChainId.value }}</span>, but the console's node is on
          chain <span class="font-mono tabular-nums">{{ network.nodeChainId.value }}</span>, so the console sends
          nothing. Switch the wallet to that chain, or select a node on the wallet's chain in the top bar.
        </p>
        <p v-if="wallet.mismatch.value.nodeMismatch">
          The wallet's node is <span class="font-mono break-all">{{ wallet.walletNodeUrl.value }}</span>,
          but the console reads from
          <span class="font-mono break-all">{{ network.currentNode.value }}</span>. Sends may be
          accepted by a node that does not run Settlement. Set both to the same node to rule that out.
        </p>
      </AlertDescription>
    </div>
  </Alert>
</template>
