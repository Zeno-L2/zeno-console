<script setup lang="ts">
import { computed } from 'vue'
import { Address, Badge, Card, CardContent, CardDescription, CardHeader, CardTitle, DescriptionItem, Progress } from 'nom-ui-vue'
import type { ContractView, ReadAnswer, TagName } from 'zeno-client'
import type { Checked } from '../core/verification'

const props = defineProps<{
  view: Checked<ReadAnswer<ContractView>>
  /** The tag the gateway answered at. */
  answeredTag: TagName
}>()

const result = computed(() => props.view.result)

/** The finalized view is a past one: a purchase after it already counts for the next call. */
const outOfStorage = computed(() => {
  const q = result.value?.quota
  return !!q && q.used >= q.purchased && props.answeredTag !== 'finalized'
})

const quotaPercent = computed(() => {
  const q = result.value?.quota
  if (!q || q.purchased === 0n) return 0
  return Math.min(100, Number((q.used * 10_000n) / q.purchased) / 100)
})
</script>

<template>
  <Card>
    <CardHeader>
      <CardTitle>Contract</CardTitle>
      <CardDescription>
        Batch <span class="font-mono tabular-nums">{{ view.batchId }}</span>, read at
        {{ answeredTag }}.
      </CardDescription>
    </CardHeader>
    <CardContent v-if="result" class="grid gap-6 sm:grid-cols-2">
      <DescriptionItem label="CodeHash">
        <span class="font-mono text-xs break-all">{{ result.codeHash }}</span>
      </DescriptionItem>
      <DescriptionItem label="code_hash">
        <span class="font-mono text-xs break-all">{{ result.sourceCodeHash }}</span>
      </DescriptionItem>
      <DescriptionItem label="Upgrade policy">
        <Badge variant="secondary">{{ result.upgradePolicy }}</Badge>
      </DescriptionItem>
      <DescriptionItem label="Owner">
        <Address v-if="result.owner" :address="result.owner" />
        <span v-else class="text-muted-foreground">None</span>
      </DescriptionItem>
      <DescriptionItem v-if="result.nativeAddress" label="Native address">
        <Address :address="result.nativeAddress" />
      </DescriptionItem>
      <DescriptionItem v-if="result.quota" label="Storage quota">
        <div class="space-y-2">
          <Progress :model-value="quotaPercent" />
          <p class="font-mono text-xs tabular-nums">
            {{ result.quota.used }} / {{ result.quota.purchased }} bytes
          </p>
          <p v-if="outOfStorage" class="text-xs text-muted-foreground" data-slot="no-storage-left">
            A call or a deposit that stores more fails until more storage is bought. With a wallet connected, the
            Manage tab offers it.
          </p>
        </div>
      </DescriptionItem>
    </CardContent>
  </Card>
</template>
