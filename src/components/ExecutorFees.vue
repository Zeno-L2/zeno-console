<script setup lang="ts">
import { settlement as znn } from 'znn-typescript-sdk'
import type {
  SettlementExecutor,
  SettlementFeeInfo,
  SettlementPeripheryConfig,
} from 'znn-typescript-sdk'
import {
  Address,
  Amount,
  Badge,
  DescriptionItem,
  EmptyState,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from 'nom-ui-vue'
import { RouterLink } from 'vue-router'
import { formatZnn, useNetwork } from '@/core'
import { missedTurn } from '@/core/batch-turn'

const props = defineProps<{
  executors: SettlementExecutor[]
  periphery: SettlementPeripheryConfig | null
  fees: SettlementFeeInfo | null
  frontierHeight: number
}>()

const { nodeChainId } = useNetwork()

function status(e: SettlementExecutor): { variant: 'success' | 'warning' | 'secondary'; label: string } {
  if (e.status !== znn.ExecutorStatus.ACTIVE) return { variant: 'secondary', label: `Status ${e.status}` }
  const missed = missedTurn(e, props.frontierHeight, nodeChainId.value)
  if (!missed) return { variant: 'success', label: 'Active' }
  return missed.backAt === null
    ? { variant: 'secondary', label: `Missed its turn in fee epoch ${missed.epoch}` }
    : { variant: 'warning', label: `Missed its turn, back at height ${missed.backAt} at the latest` }
}
</script>

<template>
  <div class="space-y-6" data-slot="executor-fees">
    <div class="grid gap-6 sm:grid-cols-2 lg:grid-cols-4">
      <DescriptionItem label="Price per byte of payload">
        <Amount v-if="periphery" :value="formatZnn(periphery.znnPerByteOfPayload)" symbol="ZNN" />
        <Badge v-else variant="warning">Not set</Badge>
      </DescriptionItem>
      <DescriptionItem label="Price per byte of state">
        <Amount v-if="periphery" :value="formatZnn(periphery.znnPerByteOfState)" symbol="ZNN" />
        <Badge v-else variant="warning">Not set</Badge>
      </DescriptionItem>
      <DescriptionItem label="Fees collected">
        <Amount v-if="fees" :value="formatZnn(fees.totalFeesCollected)" symbol="ZNN" />
      </DescriptionItem>
      <DescriptionItem label="Fees burned">
        <Amount v-if="fees" :value="formatZnn(fees.totalFeesBurned)" symbol="ZNN" />
      </DescriptionItem>
      <DescriptionItem label="Fees credited">
        <Amount v-if="fees" :value="formatZnn(fees.totalFeesCredited)" symbol="ZNN" />
      </DescriptionItem>
      <DescriptionItem label="Rewards collected">
        <Amount v-if="fees" :value="formatZnn(fees.totalRewardsCollected)" symbol="ZNN" />
      </DescriptionItem>
      <DescriptionItem label="Pending epoch">
        <template v-if="fees?.pendingEpochHead">
          epoch <span class="font-mono tabular-nums">{{ fees.pendingEpochHead.epoch }}</span>, final at height
          <span class="font-mono tabular-nums">{{ fees.pendingEpochHead.finalityHeight }}</span>
        </template>
        <span v-else class="text-muted-foreground">None</span>
      </DescriptionItem>
    </div>

    <EmptyState v-if="executors.length === 0">No executor is registered.</EmptyState>
    <Table v-else density="compact">
      <TableHeader>
        <TableRow>
          <TableHead>Pillar</TableHead>
          <TableHead>Executor</TableHead>
          <TableHead>Registered at</TableHead>
          <TableHead>Status</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        <TableRow v-for="e in executors" :key="e.executorAddress.toString()">
          <TableCell>{{ e.pillarName }}</TableCell>
          <TableCell>
            <Address :address="e.executorAddress.toString()" :link-as="RouterLink" :to="`/address/${e.executorAddress.toString()}`" />
          </TableCell>
          <TableCell class="font-mono tabular-nums">{{ e.registrationHeight }}</TableCell>
          <TableCell>
            <Badge :variant="status(e).variant">{{ status(e).label }}</Badge>
          </TableCell>
        </TableRow>
      </TableBody>
    </Table>
  </div>
</template>
