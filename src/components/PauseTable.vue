<script setup lang="ts">
import { computed } from 'vue'
import { settlement } from 'znn-typescript-sdk'
import type { SettlementPauseInfo } from 'znn-typescript-sdk'
import { Badge, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from 'nom-ui-vue'
import { RouterLink } from 'vue-router'
import { domainPhase, phaseOf } from '@/core/pause'
import type { PausePhase } from '@/core/pause'

const props = defineProps<{
  pause: SettlementPauseInfo
  domainIds: number[]
  frontierHeight: number
  /** The network's pause cooldown in momentums; null when unknown. */
  cooldown: number | null
}>()

interface Row {
  label: string
  domainId?: number
  submit: PausePhase
  relay: PausePhase
  /** The domain's status is paused, so of its inputs only calls without a value are taken. */
  statusPaused?: boolean
}

// A domain is paused while its own or the global scope is in force.
const rows = computed<Row[]>(() => {
  const global = props.pause.global
  const at = props.frontierHeight
  const globalSubmit = phaseOf(global?.submitPaused ?? false, global?.submitEndHeight ?? 0, at, props.cooldown)
  const globalRelay = phaseOf(global?.relayPaused ?? false, global?.relayEndHeight ?? 0, at, props.cooldown)
  return [
    { label: 'All domains', submit: globalSubmit, relay: globalRelay },
    ...props.domainIds.map((domainId) => {
      const own = props.pause.domains.find((d) => d.domainId === domainId)
      return {
        label: `Domain ${domainId}`,
        domainId,
        submit: domainPhase(globalSubmit, phaseOf(own?.submitPaused ?? false, own?.submitEndHeight ?? 0, at, props.cooldown)),
        relay: domainPhase(globalRelay, phaseOf(own?.relayPaused ?? false, own?.relayEndHeight ?? 0, at, props.cooldown)),
        statusPaused: own?.status === settlement.DomainStatus.PAUSED,
      }
    }),
  ]
})

function text(phase: PausePhase): string {
  if (phase.kind === 'paused') return `Paused, ends at height ${phase.until}`
  if (phase.kind === 'cooldown') return `Cooldown, ends at height ${phase.until}`
  if (phase.kind === 'ended') return `Ended at height ${phase.at}`
  return 'Active'
}

const variant = (phase: PausePhase) =>
  phase.kind === 'paused' ? 'warning' : phase.kind === 'active' ? 'success' : 'secondary'
</script>

<template>
  <Table density="compact" data-slot="pause-table">
    <TableHeader>
      <TableRow>
        <TableHead>Scope</TableHead>
        <TableHead>Inputs and batches</TableHead>
        <TableHead>Relay</TableHead>
      </TableRow>
    </TableHeader>
    <TableBody>
      <TableRow v-for="row in rows" :key="row.label" :data-slot="row.domainId === undefined ? 'pause-global' : `pause-${row.domainId}`">
        <TableCell>
          <RouterLink
            v-if="row.domainId !== undefined"
            :to="`/domains/${row.domainId}`"
            class="text-info underline-offset-4 hover:underline"
          >
            {{ row.label }}
          </RouterLink>
          <span v-else>{{ row.label }}</span>
        </TableCell>
        <TableCell class="space-x-2">
          <Badge v-if="!row.statusPaused || row.submit.kind !== 'active'" :variant="variant(row.submit)">{{ text(row.submit) }}</Badge>
          <Badge v-if="row.statusPaused && row.submit.kind !== 'paused'" variant="warning">Domain paused</Badge>
        </TableCell>
        <TableCell>
          <Badge :variant="variant(row.relay)">{{ text(row.relay) }}</Badge>
        </TableCell>
      </TableRow>
    </TableBody>
  </Table>
</template>
