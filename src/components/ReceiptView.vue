<script setup lang="ts">
import { computed } from 'vue'
import type { ContractInterface, DomainStatus, ReceiptResult } from 'zeno-client'
import { CircleDashedIcon, TriangleAlertIcon } from '@lucide/vue'
import { Address, Alert, AlertDescription, AlertTitle, Badge, DescriptionItem, HexView } from 'nom-ui-vue'
import { describeAsset } from '../core/labels'
import { describeReceipt, formatValue } from '../core/receipt'
import { bindingsChecked, fieldsChecked } from '../core/tx-tracker-service'
import type { ReceiptCheck } from '../core/tx-tracker-service'
import AssetAmount from './AssetAmount.vue'
import DecodedValue from './DecodedValue.vue'
import EventList from './EventList.vue'
import VerificationBadge from './VerificationBadge.vue'

const props = defineProps<{
  receipt: ReceiptResult
  /** The contract's interface, for decoding the return value, error and events. */
  iface?: ContractInterface | null
  domainStatus?: DomainStatus | null
  /** The console's check of the receipt. Every field it has not checked is marked. */
  proof?: ReceiptCheck | null
}>()

const details = computed(() => describeReceipt(props.receipt, props.iface))
const verified = computed(() => props.proof?.state === 'verified')
const checked = computed(() => fieldsChecked(props.proof))
const bound = computed(() => bindingsChecked(props.proof))
/** A field label, marked while the console has not checked the field. */
const mark = (label: string, checked: boolean) => (checked ? label : `${label} (unchecked)`)
</script>

<template>
  <div class="space-y-6" data-slot="receipt-view">
    <div class="flex flex-wrap items-center gap-3">
      <Badge :variant="details.tone">{{ mark(details.status, checked) }}</Badge>
      <VerificationBadge
        :check="{ rootChecked: proof?.state === 'verified' }"
        :failed="proof?.state === 'failed'"
        :domain-status="domainStatus"
      />
      <span class="text-ledger text-muted-foreground">read at {{ receipt.tag }}<span v-if="!verified"> (unchecked)</span></span>
    </div>

    <Alert v-if="proof?.state === 'failed'" variant="destructive" data-slot="receipt-check-failed">
      <TriangleAlertIcon />
      <div>
        <AlertTitle>The receipt failed a check</AlertTitle>
        <AlertDescription>{{ proof.reason }}</AlertDescription>
      </div>
    </Alert>
    <Alert v-else-if="proof?.state === 'waiting'" data-slot="receipt-check-waiting">
      <CircleDashedIcon />
      <div>
        <AlertTitle>The receipt is not checked yet</AlertTitle>
        <AlertDescription>{{ proof.reason }}</AlertDescription>
      </div>
    </Alert>

    <Alert :variant="details.tone === 'destructive' ? 'destructive' : 'default'" data-slot="status-explanation">
      <AlertDescription>
        <p>{{ details.explanation }}</p>
        <p v-if="details.refund">
          Your deposit was refunded to <Address :address="details.refund.recipient" />:
          <AssetAmount :asset="describeAsset(details.refund.assetId, details.refund.amount)" inline />
          <span v-if="!checked"> (unchecked)</span>
        </p>
        <p v-else-if="details.refundsDeposit">Any deposit is refunded when a call fails.</p>
      </AlertDescription>
    </Alert>

    <div class="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
      <DescriptionItem :label="mark('Domain', bound)">
        <span class="font-mono tabular-nums">{{ receipt.domainId }}</span>
      </DescriptionItem>
      <DescriptionItem :label="mark('Batch', checked)">
        <span class="font-mono tabular-nums">{{ receipt.batchId }}</span>
      </DescriptionItem>
      <DescriptionItem :label="mark('Input index', checked)">
        <span class="font-mono tabular-nums">{{ receipt.globalInputIndex }}</span>
      </DescriptionItem>
      <DescriptionItem :label="mark('Sender', bound)"><Address :address="receipt.sender" /></DescriptionItem>
      <DescriptionItem :label="mark('Gas used', checked)">
        <span class="font-mono tabular-nums">{{ details.gasUsed }}</span>
      </DescriptionItem>
      <DescriptionItem :label="mark('Abort code', checked)">
        <span class="font-mono tabular-nums">{{ details.abortCode }}</span>
      </DescriptionItem>
      <DescriptionItem :label="mark('Contract', checked)">
        <Address :address="receipt.receipt.contractId" />
      </DescriptionItem>
      <DescriptionItem v-if="receipt.input" :label="mark('Input', checked)">{{ receipt.input.kind }}</DescriptionItem>
      <DescriptionItem v-if="details.method" :label="mark('Method', checked)">
        <span class="font-mono">{{ details.method }}</span>
      </DescriptionItem>
      <DescriptionItem v-if="details.deposit" :label="mark('Deposit', checked)" data-slot="receipt-deposit">
        <AssetAmount :asset="describeAsset(details.deposit.assetId, details.deposit.amount)" inline />
      </DescriptionItem>
      <DescriptionItem v-if="receipt.input?.kind === 'BuyStorage'" :label="mark('Bytes bought', checked)">
        <span class="font-mono tabular-nums">{{ receipt.input.bytes }}</span>
      </DescriptionItem>
    </div>

    <div v-if="details.args" class="space-y-2" data-slot="receipt-args">
      <p class="text-ledger text-muted-foreground">{{ mark('Arguments', checked) }}</p>
      <div class="grid gap-3 sm:grid-cols-2">
        <DescriptionItem v-for="(value, name) in details.args" :key="name" :label="String(name)">
          <DecodedValue :text="formatValue(value)" :sender="receipt.sender" />
        </DescriptionItem>
      </div>
    </div>

    <div v-if="details.error" class="space-y-2 rounded-md border border-destructive/50 p-3">
      <p class="font-medium text-destructive">{{ mark(details.error.name, checked) }}</p>
      <div class="grid gap-3 sm:grid-cols-2">
        <DescriptionItem v-for="(value, name) in details.error.fields" :key="name" :label="String(name)">
          <DecodedValue :text="formatValue(value)" :sender="receipt.sender" />
        </DescriptionItem>
      </div>
    </div>

    <DescriptionItem v-if="details.deployer" :label="mark('Deploy or upgrade', checked)">
      <div class="space-y-1 font-mono text-xs break-all">
        <p>code_hash (deploy) or previous CodeHash (upgrade) {{ details.deployer.first }}</p>
        <p>CodeHash {{ details.deployer.codeHash }}</p>
      </div>
    </DescriptionItem>

    <div v-if="details.returnValue !== undefined" class="space-y-2">
      <p class="text-ledger text-muted-foreground">{{ mark('Return value', checked) }}</p>
      <div class="grid gap-3 sm:grid-cols-2">
        <DescriptionItem v-for="(value, name) in details.returnValue" :key="name" :label="String(name)">
          <DecodedValue :text="formatValue(value)" :sender="receipt.sender" />
        </DescriptionItem>
      </div>
    </div>
    <HexView v-else-if="receipt.returnData" :value="receipt.returnData" :label="mark('Return data', checked)" />

    <p v-if="details.decodeError" role="alert" class="text-sm text-destructive">{{ details.decodeError }}</p>

    <div class="space-y-2">
      <p class="text-ledger text-muted-foreground">{{ mark('Events', checked) }}</p>
      <EventList :events="details.events" :sender="receipt.sender" />
    </div>

    <p v-if="receipt.outbox.length > 0" class="text-sm text-muted-foreground">
      This input emitted <span class="font-mono tabular-nums">{{ receipt.outbox.length }}</span> outbox
      message{{ receipt.outbox.length === 1 ? '' : 's' }}.<span v-if="!checked"> (unchecked)</span>
    </p>
  </div>
</template>
