<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { RouterLink, useRoute } from 'vue-router'
import { Address, Alert, AlertDescription, AlertTitle, Amount, Badge, Card, CardContent, CardHeader, CardTitle, DescriptionItem, Skeleton } from 'nom-ui-vue'
import { TriangleAlertIcon } from '@lucide/vue'
import { DomainInconsistentError, NotFoundError, UnknownDomainError } from 'zeno-client'
import { OutboxProofError, WITHDRAWAL_STATE_LABEL, WithdrawalReadService, describeAsset, isFailedCheck } from '@/core'
import type { OutboxCheck } from '@/core'
import { VerificationBadge } from '@/components'
import type { WithdrawalState } from '@/core'
import { useLiveHead } from '@/core'
import InconsistentBanner from '@/components/InconsistentBanner.vue'
import BatchFinalAt from '@/components/BatchFinalAt.vue'
import RpcJson from '@/components/RpcJson.vue'

const route = useRoute()
const outboxId = computed(() => String(route.params.outboxId ?? '').toLowerCase())
const valid = computed(() => /^[0-9a-f]{64}$/.test(outboxId.value))

const result = ref<OutboxCheck | null>(null)
const state = ref<WithdrawalState | null>(null)
const isLoading = ref(false)
/** The text of an OutboxProofError: a check on the proof failed. */
const proofError = ref<string | null>(null)
const inconsistent = ref<string | null>(null)
const error = ref<string | null>(null)
// Only the latest load may write state.
let requestId = 0
let loaded: string | null = null

function clearErrors() {
  proofError.value = null
  inconsistent.value = null
  error.value = null
}

async function load() {
  if (!valid.value) return
  const id = ++requestId
  const target = outboxId.value
  if (target !== loaded) {
    result.value = null
    state.value = null
    clearErrors()
    loaded = target
  }
  isLoading.value = true
  // What the last read said stays until this one ends: a screen reader
  // would read an alert that goes and comes back again each time.
  try {
    const service = WithdrawalReadService.getInstance()
    const checked = await service.checkProof(target)
    if (id !== requestId) return
    result.value = checked
    const next = checked.checked ? await service.withdrawalState(checked.proof) : null
    if (id !== requestId) return
    state.value = next
    clearErrors()
  } catch (err) {
    if (id !== requestId) return
    clearErrors()
    if (err instanceof OutboxProofError || isFailedCheck(err)) {
      proofError.value = err.message
      result.value = null
      state.value = null
    } else if (err instanceof DomainInconsistentError) inconsistent.value = err.message
    else if (err instanceof NotFoundError) error.value = 'No outbox message has this id'
    else if (err instanceof UnknownDomainError) error.value = err.message
    else error.value = err instanceof Error ? err.message : 'The outbox message could not be read.'
  } finally {
    if (id === requestId) isLoading.value = false
  }
}

onMounted(load)
watch(outboxId, load)

/** The checked message; null while the answer is the gateway's word. */
const proof = computed(() => (result.value?.checked ? result.value.proof : null))

// The domain whose head is followed: its status, and a new batch
// reloads the page.
const headDomain = computed(() => {
  const r = result.value
  if (!r) return null
  if (r.checked) return r.proof.domainId
  return 'unverified' in r.raw ? r.raw.unverified.domainId : null
})

// An unchecked message turns checked once the node holds its batch.
const head = useLiveHead(headDomain, load)
</script>

<template>
  <Alert v-if="!valid" variant="destructive">
    <TriangleAlertIcon />
    <div>
      <AlertTitle>Not an outbox id</AlertTitle>
      <AlertDescription>An outbox id is 64 hex characters.</AlertDescription>
    </div>
  </Alert>

  <div v-else class="mx-auto max-w-3xl space-y-6">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="min-w-0">
        <h2 class="text-2xl font-semibold tracking-tight">Outbox message</h2>
        <Address :address="outboxId" :start="12" :end="8" />
      </div>
      <VerificationBadge
        v-if="result || proofError"
        :check="result ? { rootChecked: result.checked } : null"
        :domain-status="head?.status"
        :failed="proofError !== null"
      />
    </div>

    <InconsistentBanner
      v-if="headDomain !== null && (head?.status === 'INCONSISTENT' || inconsistent)"
      :domain-id="headDomain ?? 0"
      :inconsistent-at="head?.inconsistentAt ?? null"
      :detail="inconsistent ?? undefined"
    />
    <p v-else-if="inconsistent" role="alert" class="text-sm text-destructive">{{ inconsistent }}</p>

    <Alert v-if="proofError" variant="destructive" data-slot="proof-error">
      <TriangleAlertIcon />
      <div>
        <AlertTitle>The inclusion proof failed a check</AlertTitle>
        <AlertDescription>{{ proofError }}</AlertDescription>
      </div>
    </Alert>
    <p v-else-if="error" role="alert" class="text-sm text-destructive">{{ error }}</p>

    <Skeleton v-if="isLoading && !result && !proofError" class="h-48 w-full" />

    <template v-else-if="result">
      <Alert v-if="!result.checked" data-slot="proof-pending">
        <AlertDescription>
          Settlement on your node does not hold this message's batch yet, so the console has not checked it.
        </AlertDescription>
      </Alert>
      <Alert v-else data-slot="proof-match">
        <AlertDescription>
          The inclusion proof matches the outbox root Settlement recorded for batch {{ result.proof.batchId }}, and the
          message is the requested outbox message.
        </AlertDescription>
      </Alert>

      <Card v-if="proof">
        <CardHeader class="flex-row items-center justify-between gap-2">
          <CardTitle>Message</CardTitle>
          <Badge v-if="state" :variant="WITHDRAWAL_STATE_LABEL[state].variant" data-slot="withdrawal-state">{{ WITHDRAWAL_STATE_LABEL[state].label }}</Badge>
        </CardHeader>
        <CardContent class="grid gap-6 sm:grid-cols-2">
          <DescriptionItem label="Domain">
            <RouterLink :to="`/domains/${proof.domainId}`" class="font-mono tabular-nums text-info underline-offset-4 hover:underline">
              {{ proof.domainId }}
            </RouterLink>
          </DescriptionItem>
          <DescriptionItem label="Batch">
            <RouterLink
              :to="`/batches/${proof.domainId}/${proof.batchId}`"
              class="font-mono tabular-nums text-info underline-offset-4 hover:underline"
            >
              {{ proof.batchId }}
            </RouterLink>
            <BatchFinalAt
              v-if="state === 'awaitingFinality'"
              :domain-id="proof.domainId"
              :batch-id="proof.batchId"
              class="block text-sm text-muted-foreground"
              @reached="isLoading || load()"
            />
          </DescriptionItem>
          <DescriptionItem label="Kind">{{ proof.message.kind }}</DescriptionItem>
          <DescriptionItem label="Source contract">
            <Address :address="proof.message.sourceContract" :link-as="RouterLink" :to="`/contracts/${proof.domainId}/${proof.message.sourceContract}`" :start="10" :end="8" />
          </DescriptionItem>
          <DescriptionItem v-if="proof.message.recipient" label="Recipient">
            <Address :address="proof.message.recipient" :link-as="RouterLink" :to="`/address/${proof.message.recipient}?domain=${proof.domainId}`" />
          </DescriptionItem>
          <DescriptionItem v-if="proof.message.amount" label="Amount">
            <Amount
              :value="describeAsset(proof.message.assetId ?? '', proof.message.amount).value"
              :symbol="describeAsset(proof.message.assetId ?? '', proof.message.amount).symbol"
            />
          </DescriptionItem>
          <DescriptionItem label="Outbox root">
            <Address :address="proof.outboxRoot" :start="10" :end="8" />
          </DescriptionItem>
          <DescriptionItem label="Input index">
            <span class="font-mono tabular-nums">{{ proof.message.inputIndex }}</span>
          </DescriptionItem>
        </CardContent>
      </Card>

      <RpcJson :data="result.raw" :rpc="{ method: 'zeno_getOutboxProof', params: [outboxId] }" />
    </template>
  </div>
</template>
