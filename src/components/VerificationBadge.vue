<script setup lang="ts">
import { computed } from 'vue'
import { Badge, Tooltip, TooltipContent, TooltipTrigger } from 'nom-ui-vue'
import { CircleCheckIcon, CircleDashedIcon, ServerIcon, TriangleAlertIcon } from '@lucide/vue'
import { verificationNote, verificationState } from '../core/verification'
import type { VerificationInput } from '../core/verification'

const props = defineProps<VerificationInput>()

const state = computed(() => verificationState(props))
const note = computed(() => verificationNote(props))

const LABELS = {
  verified: 'Verified',
  pending: 'Pending',
  gateway: 'Gateway',
  inconsistent: 'Inconsistent',
} as const

const DESCRIPTIONS = {
  verified:
    'Your console checked this value against the root that Settlement, read from your node, records for its batch.',
  pending:
    'Not checked yet. The console has not confirmed this answer against Settlement at the height it read.',
  gateway: 'Reported by the gateway with no proof. The console has not checked it.',
  inconsistent: 'The domain is inconsistent or a check failed. Treat this value as untrusted.',
} as const

const variant = computed(
  () => ({ verified: 'success', pending: 'pending', gateway: 'secondary', inconsistent: 'destructive' }) as const
)
</script>

<template>
  <Tooltip>
    <TooltipTrigger as-child>
      <span class="inline-flex" data-slot="verification-badge" :data-state="state">
        <Badge :variant="variant[state]">
          <CircleCheckIcon v-if="state === 'verified'" />
          <CircleDashedIcon v-else-if="state === 'pending'" />
          <ServerIcon v-else-if="state === 'gateway'" />
          <TriangleAlertIcon v-else />
          {{ LABELS[state] }}
        </Badge>
      </span>
    </TooltipTrigger>
    <TooltipContent class="max-w-xs">
      <p>{{ DESCRIPTIONS[state] }}</p>
      <p v-if="note" class="mt-1 text-xs">{{ note }}</p>
    </TooltipContent>
  </Tooltip>
</template>
