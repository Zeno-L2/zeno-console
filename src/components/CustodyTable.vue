<script setup lang="ts">
import { QSR_ZTS, ZNN_ZTS } from 'znn-typescript-sdk'
import { Address, EmptyState, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from 'nom-ui-vue'
import { RouterLink } from 'vue-router'
import { describeAsset } from '@/core'
import type { CustodyCoverage, CustodyRow } from '@/core'
import AssetAmount from './AssetAmount.vue'

defineProps<{
  rows: CustodyRow[]
  coverage: CustodyCoverage
}>()

const SYMBOLS: Record<string, string> = { [ZNN_ZTS.toString()]: 'ZNN', [QSR_ZTS.toString()]: 'QSR' }

/** What Settlement stores for a token without a limit: 2^256 - 1. */
const NO_LIMIT = 2n ** 256n - 1n
</script>

<template>
  <EmptyState v-if="rows.length === 0" data-slot="custody-table">
    Settlement holds no {{ coverage === 'all' ? 'custody' : 'ZNN or QSR' }} for these domains.
  </EmptyState>
  <Table v-else density="compact" data-slot="custody-table">
    <TableHeader>
      <TableRow>
        <TableHead>Domain</TableHead>
        <TableHead>Asset</TableHead>
        <TableHead>Deposited</TableHead>
        <TableHead>Pending withdrawals</TableHead>
        <TableHead>Released</TableHead>
        <TableHead>Limit per batch</TableHead>
        <TableHead>Queue depth</TableHead>
      </TableRow>
    </TableHeader>
    <TableBody>
      <TableRow v-for="row in rows" :key="`${row.domainId}-${row.assetId}`">
        <TableCell>
          <RouterLink :to="`/domains/${row.domainId}`" class="font-mono tabular-nums text-info underline-offset-4 hover:underline">
            {{ row.domainId }}
          </RouterLink>
        </TableCell>
        <TableCell>
          <span v-if="SYMBOLS[row.zts]" class="font-medium">{{ SYMBOLS[row.zts] }}</span>
          <Address v-else :address="row.zts" :start="8" :end="6" />
        </TableCell>
        <TableCell v-for="(amount, i) in [row.info.totalDeposited, row.info.pendingWithdrawalReserve, row.info.totalReleased]" :key="i">
          <AssetAmount :asset="describeAsset(row.assetId, amount.toString())" hide-address />
        </TableCell>
        <TableCell data-slot="batch-limit">
          <template v-if="row.info.maxBatchWithdrawal === NO_LIMIT">None</template>
          <AssetAmount v-else :asset="describeAsset(row.assetId, row.info.maxBatchWithdrawal.toString())" hide-address />
        </TableCell>
        <TableCell class="font-mono tabular-nums">{{ row.queueDepth }}</TableCell>
      </TableRow>
    </TableBody>
  </Table>
  <p v-if="coverage !== 'all'" class="mt-3 text-sm text-muted-foreground" data-slot="custody-more">
    {{
      coverage === 'more'
        ? 'Settlement holds more tokens than are listed here.'
        : 'The console could not read which other tokens Settlement holds.'
    }}
  </p>
</template>
