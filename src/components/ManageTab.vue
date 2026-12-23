<script setup lang="ts">
import { computed, onBeforeUnmount, ref, toRef, watch } from 'vue'
import { RouterLink } from 'vue-router'
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Amount,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Checkbox,
  EmptyState,
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  Input,
  Label,
} from 'nom-ui-vue'
import type { ContractFeatures, ContractInterface, ContractView } from 'zeno-client'
import type { Check } from '@/core/verification'
import { formatZnn, parseOwner } from '@/core'
import { TriangleAlertIcon } from '@lucide/vue'
import { DEFAULT_PLASMA_LIMIT } from '@/core/composables/useContractCall'
import { useContractManage } from '@/core/composables/useContractManage'
import DepositHeldBack from '@/components/DepositHeldBack.vue'
import { useDepositCheck } from '@/core/composables/useDepositCheck'
import { useWalletProvider } from '@/core/composables/useWalletProvider'

const props = defineProps<{
  domainId: number
  contractId: string
  view: ContractView | null
  check: Check | null
  features: ContractFeatures | null
  /** The contract's interface, when one is loaded. It says whether the contract takes a deposit without a call. */
  iface?: ContractInterface | null
}>()

const wallet = useWalletProvider()
const depositCheck = useDepositCheck(toRef(props, 'iface'))
const manage = useContractManage({
  domainId: toRef(props, 'domainId'),
  contractId: toRef(props, 'contractId'),
  view: toRef(props, 'view'),
  check: toRef(props, 'check'),
  features: toRef(props, 'features'),
  beforeDeposit: depositCheck.allows,
})

const depositToken = ref(manage.ZNN)
const depositAmount = ref('')
const depositPlasma = ref(DEFAULT_PLASMA_LIMIT)
const storageBytes = ref('')
const storageFee = ref<bigint | null>(null)
const newOwner = ref('')
const renounceConfirmed = ref(false)
/** A deposit is on its way to the wallet. The form keeps what was pressed until it is through. */
const isDepositing = ref(false)

const nothing = computed(() => !Object.values(manage.available.value).some(Boolean))

/** Why the typed address cannot be the new owner. Null while the field is empty. */
const ownerProblem = computed(() => {
  if (newOwner.value.trim() === '') return null
  try {
    parseOwner(newOwner.value)
    return null
  } catch (err) {
    return (err as Error).message
  }
})

const noDepositHandler = computed(() => !!props.iface && props.iface.on_deposit === null)
const payableMethods = computed(() => (props.iface?.methods ?? []).filter((m) => m.payable).map((m) => m.name))

// What the gateway expects is about one deposit from one account to one contract. A deposit whose
// tab is left before the wallet is asked is not sent: nobody would see what became of it.
watch(
  [depositToken, depositAmount, depositPlasma, () => props.domainId, () => props.contractId, wallet.address],
  depositCheck.reset
)
onBeforeUnmount(depositCheck.reset)

async function previewFee() {
  storageFee.value = /^\d+$/.test(storageBytes.value) ? await manage.storageFee(BigInt(storageBytes.value)) : null
}

async function sendDeposit(anyway: boolean) {
  if (!/^\d+$/.test(depositPlasma.value)) return
  const signal = depositCheck.start()
  isDepositing.value = true
  try {
    await manage.deposit(depositToken.value, depositAmount.value, BigInt(depositPlasma.value), anyway, signal)
  } finally {
    isDepositing.value = false
  }
}
const submitDeposit = () => sendDeposit(false)

function submitStorage() {
  if (!/^\d+$/.test(storageBytes.value)) return
  manage.buyStorage(BigInt(storageBytes.value))
}
</script>

<template>
  <div class="space-y-6" data-slot="manage-tab">
    <Alert v-if="!wallet.isConnected.value">
      <TriangleAlertIcon />
      <div>
        <AlertTitle>Connect a wallet</AlertTitle>
        <AlertDescription>Every action here is a send that your wallet signs.</AlertDescription>
      </div>
    </Alert>

    <p v-if="manage.ownerUnchecked.value" class="text-sm text-muted-foreground" data-slot="owner-unchecked">
      The console has not checked this contract's owner against Settlement yet, so Ownership and Upgrade stay hidden. They show once the contract's batch is checked.
    </p>

    <EmptyState v-if="wallet.isConnected.value && nothing && !manage.ownerUnchecked.value" title="Nothing to manage">
      This domain offers no action you can take on this contract with the connected address.
    </EmptyState>

    <Card v-if="manage.available.value.deposit" data-slot="manage-deposit">
      <CardHeader>
        <CardTitle>Deposit</CardTitle>
        <CardDescription>Send a token to the contract with no call.</CardDescription>
      </CardHeader>
      <CardContent v-if="noDepositHandler" class="space-y-2 text-sm" data-slot="no-deposit-handler">
        <p>
          This contract takes no deposit without a call. It would fail, and the deposit would come back only as a
          withdrawal.
        </p>
        <p v-if="payableMethods.length > 0">
          To pay the contract, attach the deposit to a call on the Call tab. It takes one with
          <span class="font-mono">{{ payableMethods.join(', ') }}</span>.
        </p>
      </CardContent>
      <!-- In place of CardContent, because a fieldset can lock all of its fields. -->
      <fieldset v-else :disabled="isDepositing" class="grid min-w-0 gap-4 p-6 pt-0 sm:grid-cols-3" data-slot="deposit-form">
        <Field>
          <FieldLabel for="m-token">Token standard</FieldLabel>
          <Input id="m-token" v-model="depositToken" class="font-mono" />
        </Field>
        <Field>
          <FieldLabel for="m-amount">Amount</FieldLabel>
          <Input id="m-amount" v-model="depositAmount" numeric />
        </Field>
        <Field>
          <FieldLabel for="m-plasma">Plasma limit</FieldLabel>
          <Input id="m-plasma" v-model="depositPlasma" numeric />
        </Field>
        <div class="sm:col-span-3">
          <Button :disabled="manage.isSending.value || !wallet.isConnected.value" @click="submitDeposit">Deposit</Button>
        </div>
        <p role="status" class="text-sm text-muted-foreground empty:sr-only sm:col-span-3" data-slot="deposit-checking">
          <template v-if="depositCheck.isAsking.value">Asking the gateway what this deposit would do.</template>
        </p>
        <!-- Below the button: above it, it would move its own button to where the second click of a double click lands. -->
        <DepositHeldBack
          v-if="depositCheck.expected.value"
          class="sm:col-span-3"
          :details="depositCheck.expected.value"
          :disabled="manage.isSending.value"
          @anyway="sendDeposit(true)"
        />
      </fieldset>
    </Card>

    <Card v-if="manage.available.value.buyStorage" data-slot="manage-storage">
      <CardHeader>
        <CardTitle>Buy storage</CardTitle>
        <CardDescription>The fee is the bytes times the state price.</CardDescription>
      </CardHeader>
      <CardContent class="space-y-4">
        <Field>
          <FieldLabel for="m-bytes">Bytes</FieldLabel>
          <Input id="m-bytes" v-model="storageBytes" numeric @update:model-value="previewFee" />
          <FieldDescription v-if="storageFee !== null">
            Fee <Amount :value="formatZnn(storageFee)" symbol="ZNN" />
          </FieldDescription>
        </Field>
        <Button :disabled="manage.isSending.value || !wallet.isConnected.value" @click="submitStorage">Buy storage</Button>
      </CardContent>
    </Card>

    <Card v-if="manage.available.value.ownership" data-slot="manage-ownership">
      <CardHeader>
        <CardTitle>Ownership</CardTitle>
        <CardDescription>Hand the contract to another address, or give it up for good.</CardDescription>
      </CardHeader>
      <CardContent class="space-y-6">
        <div class="space-y-3">
          <Field>
            <FieldLabel for="m-owner">New owner</FieldLabel>
            <Input
              id="m-owner"
              v-model="newOwner"
              class="font-mono"
              placeholder="z1q..."
              :aria-invalid="ownerProblem !== null ? true : undefined"
            />
            <FieldError v-if="ownerProblem" data-slot="owner-problem">{{ ownerProblem }}</FieldError>
          </Field>
          <Button
            :disabled="manage.isSending.value || newOwner.trim() === '' || ownerProblem !== null"
            @click="manage.transferOwnership(newOwner)"
          >
            Transfer ownership
          </Button>
        </div>
        <div class="space-y-3 rounded-md border border-destructive/50 p-3">
          <p class="font-medium text-destructive">Renounce ownership</p>
          <p class="text-sm text-muted-foreground">
            This transfers the contract to the zero address. Nobody can upgrade it or change its owner
            afterwards. It cannot be undone.
          </p>
          <div class="flex items-center gap-2">
            <Checkbox id="m-renounce" v-model="renounceConfirmed" />
            <Label for="m-renounce">I understand this is permanent</Label>
          </div>
          <Button variant="destructive" :disabled="!renounceConfirmed || manage.isSending.value" @click="manage.renounceOwnership()">
            Renounce ownership
          </Button>
        </div>
      </CardContent>
    </Card>

    <Card v-if="manage.available.value.upgrade" data-slot="manage-upgrade">
      <CardHeader>
        <CardTitle>Upgrade</CardTitle>
        <CardDescription>Replace the module. The contract keeps its storage and its id.</CardDescription>
      </CardHeader>
      <CardContent>
        <RouterLink :to="`/deploy?upgrade=${contractId}&domain=${domainId}`"><Button>Upgrade this contract</Button></RouterLink>
      </CardContent>
    </Card>

    <p v-if="manage.error.value" role="alert" class="text-sm text-destructive">{{ manage.error.value }}</p>
    <p v-if="manage.lastHash.value" class="text-sm" data-slot="manage-sent">
      Sent.
      <RouterLink :to="`/tx/${manage.lastHash.value}`" class="font-mono text-xs break-all underline">
        {{ manage.lastHash.value }}
      </RouterLink>
    </p>
  </div>
</template>
