<script setup lang="ts">
import { Alert, AlertDescription, AlertTitle, Button, DescriptionItem } from 'nom-ui-vue'
import { TriangleAlertIcon } from '@lucide/vue'
import { formatValue } from '@/core'
import type { ReceiptDetails } from '@/core'

/** Says why the gateway expects a deposit to fail, and offers to send it all the same. */
defineProps<{ details: ReceiptDetails; disabled: boolean }>()
defineEmits<{ anyway: [] }>()

/** What a contract built with the contract SDK aborts with when it has no deposit handler. */
const NO_DEPOSIT_HANDLER = -3
</script>

<template>
  <Alert variant="warning" data-slot="deposit-held-back">
    <TriangleAlertIcon />
    <div>
      <AlertTitle>The gateway expects this deposit to fail</AlertTitle>
      <AlertDescription class="space-y-2">
        <template v-if="details.status === 'REVERT' && details.error">
          <p>
            The contract refuses it with <span class="font-mono">{{ details.error.name }}</span>.
            {{ details.errorDescription }}
          </p>
          <DescriptionItem v-for="(value, name) in details.error.fields" :key="name" :label="String(name)">
            <span class="font-mono tabular-nums break-all">{{ formatValue(value) }}</span>
          </DescriptionItem>
        </template>
        <p v-else-if="details.status === 'REVERT'">
          The contract refuses it with the abort code
          <span class="font-mono tabular-nums">{{ details.abortCode }}</span>.
          {{
            details.abortCode === NO_DEPOSIT_HANDLER
              ? 'A contract built with the contract SDK gives this code when it takes no deposit without a call.'
              : 'The contract\'s interface file, which the Overview tab takes, says what the code means.'
          }}
        </p>
        <!-- The usual text of UNAUTHORIZED is about an owner's action, which a deposit is not. -->
        <p v-else-if="details.status === 'UNAUTHORIZED'">
          <span class="font-mono">{{ details.status }}</span>: The contract tried to write state that only the runtime may write.
        </p>
        <p v-else><span class="font-mono">{{ details.status }}</span>: {{ details.explanation }}</p>
        <p>
          Nothing was sent. A deposit that fails comes back only as a withdrawal. A send you just made, such as a
          storage purchase, counts once it is in a batch.
        </p>
        <Button size="sm" variant="outline" :disabled="disabled" @click="$emit('anyway')">Deposit anyway</Button>
      </AlertDescription>
    </div>
  </Alert>
</template>
