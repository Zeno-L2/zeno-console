<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { RouterLink, useRoute, useRouter } from 'vue-router'
import {
  Address,
  Alert,
  AlertDescription,
  AlertTitle,
  Amount,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  EmptyState,
  Label,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from 'nom-ui-vue'
import { TriangleAlertIcon } from '@lucide/vue'
import { WITHDRAWAL_STATE_LABEL, describeAsset, useDomains, useLiveHead, useMomentumTick } from '@/core'
import { VerificationBadge } from '@/components'
import DomainSelect from '@/components/DomainSelect.vue'
import { useWalletProvider } from '@/core/composables/useWalletProvider'
import { useWithdrawals } from '@/core/composables/useWithdrawals'

const wallet = useWalletProvider()
const w = useWithdrawals()
const route = useRoute()
const router = useRouter()
const { defaultDomainId } = useDomains()

const domainId = computed(() => {
  const value = route.query.domain
  return typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : defaultDomainId.value
})

function selectDomain(id: number) {
  router.replace({ path: route.path, query: { ...route.query, domain: String(id) } })
}

// "Mine only" lists the withdrawals addressed to the connected address. It starts on with a wallet.
const mine = ref(wallet.isConnected.value)
const recipient = computed(() => (mine.value && wallet.address.value) || null)

onMounted(() => w.load(domainId.value, recipient.value))
watch([domainId, recipient], () => w.load(domainId.value, recipient.value))
watch(
  () => wallet.address.value,
  (address, previous) => {
    if (!address) mine.value = false
    else if (!previous) mine.value = true
  }
)

// Every state but these two can change with the next momentum: a batch becomes final, or
// Settlement receives a relay or a release.
const moving = computed(() => w.withdrawals.value.some((x) => x.state !== 'released' && x.state !== 'refused'))
const refresh = () => w.refresh(domainId.value, recipient.value)
useMomentumTick(() => {
  if (moving.value || w.loadError.value || w.isStale.value) refresh()
  // A release needs no list.
  if (!moving.value) w.refreshRelease(domainId.value)
})
// A new batch can bring new withdrawals.
useLiveHead(domainId, refresh)

// The send carries the domain of the click. The reload uses the page's current domain.
async function relay(outboxId: string) {
  await w.relay(domainId.value, outboxId)
  if (!w.error.value) await w.load(domainId.value, recipient.value)
}

const relayable = computed(() => w.withdrawals.value.filter((x) => x.state === 'relayable').length)
const awaitingFinality = computed(() => w.withdrawals.value.filter((x) => x.state === 'awaitingFinality').length)
const emptyText = computed(() => {
  if (w.isLoading.value) return 'Reading the outbox.'
  if (w.more.value) return 'No withdrawals among the newest outbox messages.'
  return recipient.value ? 'No withdrawals are addressed to this address.' : 'No withdrawals in this domain.'
})
const queued = computed(() => w.withdrawals.value.filter((x) => x.state === 'queued').length)

const releaseSent = computed(() => w.releasesSent.value.has(domainId.value))
// Settlement refuses any other release, and it would still cost plasma.
const canRelease = computed(
  () => wallet.isConnected.value && w.hasQueued.value && !w.relayPaused.value && !w.isReleasing.value && !releaseSent.value
)
</script>

<template>
  <div class="space-y-6">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="flex flex-wrap items-center gap-3">
        <h2 class="text-2xl font-semibold tracking-tight">Withdrawals</h2>
        <DomainSelect :model-value="domainId" @update:model-value="selectDomain" />
        <div v-if="wallet.isConnected.value" class="flex items-center gap-2">
          <Switch id="withdrawals-mine" v-model="mine" />
          <Label for="withdrawals-mine">Mine only</Label>
        </div>
      </div>
      <Button variant="outline" :disabled="!canRelease" @click="w.release(domainId)">
        {{ w.isReleasing.value ? 'Waiting for wallet' : releaseSent ? 'Release sent' : 'Release withdrawals' }}
      </Button>
    </div>

    <Alert v-if="!wallet.isConnected.value">
      <TriangleAlertIcon />
      <div>
        <AlertTitle>Connect a wallet to relay or release</AlertTitle>
        <AlertDescription>The list shows every withdrawal of the domain. Relay and Release are open to anyone, and each needs a wallet to sign the send.</AlertDescription>
      </div>
    </Alert>

    <Alert v-if="w.relayPaused.value" variant="destructive" data-slot="relay-paused">
      <TriangleAlertIcon />
      <div>
        <AlertTitle>Relaying is paused</AlertTitle>
        <AlertDescription>
          Settlement rejects relays and releases for this domain while the pause lasts. The
          <RouterLink to="/network" class="underline">Network page</RouterLink> shows when it ends at the latest.
        </AlertDescription>
      </div>
    </Alert>

    <p v-if="w.error.value" role="alert" class="text-sm text-destructive" data-slot="withdrawal-error">{{ w.error.value }}</p>
    <p v-if="w.loadError.value" role="alert" class="text-sm text-destructive" data-slot="withdrawal-load-error">{{ w.loadError.value }}</p>
    <p v-if="w.lastHash.value" class="text-sm" data-slot="withdrawal-sent">
      Sent.
      <RouterLink :to="`/tx/${w.lastHash.value}`" class="font-mono text-xs break-all underline">{{ w.lastHash.value }}</RouterLink>
    </p>

    <Card v-if="!w.loadError.value">
      <CardHeader>
        <CardTitle>Withdrawals</CardTitle>
        <CardDescription>
          A withdrawal can be relayed once its batch is final. The relay registers it with Settlement, and
          anyone can then release the queue.
          <span v-if="w.withdrawals.value.length > 0" data-slot="withdrawal-counts">
            <span class="font-mono tabular-nums">{{ relayable }}</span> ready to relay,
            <span class="font-mono tabular-nums">{{ awaitingFinality }}</span> waiting for finality,
            <span class="font-mono tabular-nums">{{ queued }}</span> queued.
          </span>
        </CardDescription>
      </CardHeader>
      <CardContent>
        <EmptyState v-if="w.withdrawals.value.length === 0">
          {{ emptyText }}
        </EmptyState>
        <Table v-else density="compact">
          <TableHeader>
            <TableRow>
              <TableHead>Amount</TableHead>
              <TableHead>Recipient</TableHead>
              <TableHead>Batch</TableHead>
              <TableHead>State</TableHead>
              <TableHead>Verification</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow v-for="x in w.withdrawals.value" :key="x.item.outboxId" :data-state="x.state">
              <TableCell>
                <Amount
                  :value="describeAsset(x.item.assetId ?? '', x.item.amount).value"
                  :symbol="describeAsset(x.item.assetId ?? '', x.item.amount).symbol"
                />
              </TableCell>
              <TableCell><Address v-if="x.item.recipient" :address="x.item.recipient" :copy="false" /></TableCell>
              <TableCell class="font-mono tabular-nums">{{ x.item.batchId }}</TableCell>
              <TableCell>
                <Badge :variant="WITHDRAWAL_STATE_LABEL[x.state].variant">{{ WITHDRAWAL_STATE_LABEL[x.state].label }}</Badge>
              </TableCell>
              <TableCell><VerificationBadge :check="null" /></TableCell>
              <TableCell class="text-right">
                <Button
                  v-if="x.state === 'relayable'"
                  size="sm"
                  :disabled="w.relayPaused.value || w.busyId.value !== null || w.relaysSent.value.has(x.item.outboxId) || !wallet.isConnected.value"
                  @click="relay(x.item.outboxId)"
                >
                  {{ w.busyId.value === x.item.outboxId ? 'Waiting for wallet' : w.relaysSent.value.has(x.item.outboxId) ? 'Relay sent' : 'Relay' }}
                </Button>
              </TableCell>
            </TableRow>
          </TableBody>
        </Table>
        <p v-if="w.more.value" data-slot="withdrawals-more" class="mt-3 text-sm text-muted-foreground">
          The list stops at the newest part of the outbox. Older withdrawals are not listed.
        </p>
      </CardContent>
    </Card>
  </div>
</template>
