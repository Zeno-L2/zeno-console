<script setup lang="ts">
import { computed } from 'vue'
import type { SettlementPauseInfo } from 'znn-typescript-sdk'
import { Alert, AlertDescription, AlertTitle, Badge } from 'nom-ui-vue'
import { PauseIcon } from '@lucide/vue'
import { inForce } from '@/core/pause'

const props = defineProps<{
  pause: SettlementPauseInfo | null
  frontierHeight: number
  /** When set, only the global pause and this domain's pause count. */
  domainId?: number
}>()

interface Active {
  scope: string
  submit: number | null
  relay: number | null
}

const active = computed<Active[]>(() => {
  const out: Active[] = []
  const at = props.frontierHeight
  const end = (paused: boolean, endHeight: number) => (inForce(paused, endHeight, at) ? endHeight : null)
  const global = props.pause?.global
  if (global) {
    const submit = end(global.submitPaused, global.submitEndHeight)
    const relay = end(global.relayPaused, global.relayEndHeight)
    if (submit !== null || relay !== null) out.push({ scope: 'All domains', submit, relay })
  }
  for (const d of props.pause?.domains ?? []) {
    if (props.domainId !== undefined && d.domainId !== props.domainId) continue
    const submit = end(d.submitPaused, d.submitEndHeight)
    const relay = end(d.relayPaused, d.relayEndHeight)
    if (submit !== null || relay !== null) out.push({ scope: `Domain ${d.domainId}`, submit, relay })
  }
  return out
})
</script>

<template>
  <Alert v-if="active.length > 0" data-slot="pause-banner">
    <PauseIcon />
    <div>
      <AlertTitle>Settlement is paused</AlertTitle>
      <AlertDescription>
        <ul class="mt-2 space-y-1">
          <li v-for="entry in active" :key="entry.scope" class="flex flex-wrap items-center gap-2">
            <span class="font-medium">{{ entry.scope }}</span>
            <Badge v-if="entry.submit !== null" variant="warning">
              Inputs and batches paused, ends at height {{ entry.submit }}
            </Badge>
            <Badge v-if="entry.relay !== null" variant="warning">Relay paused, ends at height {{ entry.relay }}</Badge>
          </li>
        </ul>
      </AlertDescription>
    </div>
  </Alert>
</template>
