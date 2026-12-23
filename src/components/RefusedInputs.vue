<script setup lang="ts">
import { toRef } from 'vue'
import { Alert, AlertDescription, AlertTitle } from 'nom-ui-vue'
import { PauseIcon } from '@lucide/vue'
import { useRefusedInputs } from '@/core/composables/useRefusedInputs'

const props = defineProps<{ domainId: number }>()

const refused = useRefusedInputs(toRef(props, 'domainId'))
</script>

<template>
  <Alert v-if="refused" variant="warning" data-slot="refused-inputs">
    <PauseIcon />
    <div>
      <AlertTitle>Domain {{ domainId }} is paused</AlertTitle>
      <AlertDescription>
        <p v-if="refused.kind === 'all'">
          Until height {{ refused.until }} at the latest, Settlement refuses every deposit, call, storage purchase, deploy
          and upgrade.
        </p>
        <p v-else>
          Settlement refuses deposits, storage purchases, deploys, upgrades and calls that carry a value. A call without a
          value still goes through.
        </p>
        <p>A refused send has no effect. The amount it carried goes back to the sender.</p>
      </AlertDescription>
    </div>
  </Alert>
</template>
