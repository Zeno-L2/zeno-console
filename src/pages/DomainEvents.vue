<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { Card, CardContent, CursorPagination, EmptyState, Skeleton } from 'nom-ui-vue'
import type { TagName } from 'zeno-client'
import { GatewayService, InterfaceResolver } from '@/core'
import { TagSelector } from '@/components'
import { CURSOR_PAGE_SIZES, useCursorList, useLiveHead } from '@/core'
import EventTable from '@/components/EventTable.vue'
import ListNotices from '@/components/ListNotices.vue'

const route = useRoute()
const domainId = computed(() => Number(route.params.domainId))
const tag = ref<TagName>('latest')
const answeredTag = ref<TagName>('latest')

const list = useCursorList(async (cursor, limit) => {
  const domain = domainId.value
  const gateway = GatewayService.getInstance()
  const client = await gateway.client()
  const { value, tag: used } = await gateway.withTagFallback(tag.value, (t) =>
    client.getEvents({ domainId: domain, toBatch: t, limit, cursor: cursor ?? undefined })
  )
  answeredTag.value = used as TagName
  // Read before the rows show, so none is decoded with the interface of other code.
  const items = await InterfaceResolver.getInstance().withInterfaces(domain, value.unverified.items)
  return { unverified: { ...value.unverified, items } }
}, 'Failed to load the events')

// Only the newest page follows the head, so rows do not shift under the reader.
const head = useLiveHead(domainId, list.refresh)

onMounted(() => {
  list.reset()
})
watch(domainId, list.restart)
watch(tag, list.reset)

const isUnreached = computed(() => list.page.value?.batchId === null && list.items.value.length === 0)
</script>

<template>
  <Card>
    <CardContent class="space-y-4 pt-6">
      <div class="flex justify-end">
        <TagSelector v-model="tag" />
      </div>

      <ListNotices
        :domain-id="domainId"
        :tag="tag"
        :answered-tag="answeredTag"
        :head="head"
        :cause="list.cause.value"
        :error="list.error.value"
      />

      <Skeleton v-if="list.isLoading.value && !list.page.value" class="h-48 w-full" />
      <EmptyState v-else-if="isUnreached" data-slot="unreached">No batch has reached {{ answeredTag }} yet</EmptyState>
      <EventTable
        v-else-if="list.page.value"
        :items="list.items.value"
        :domain-id="domainId"
        :domain-status="head?.status ?? null"
      />

      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="text-sm text-muted-foreground" data-slot="page-number">Page {{ list.pageNumber.value }}</span>
        <CursorPagination
          :has-previous="list.hasNewer.value"
          :has-next="list.hasOlder.value"
          :page-size="list.pageSize.value"
          :page-sizes="CURSOR_PAGE_SIZES"
          :loading="list.isLoading.value"
          previous-label="Newer"
          next-label="Older"
          @previous="list.newer"
          @next="list.older"
          @update:page-size="(size) => (list.pageSize.value = size)"
        />
      </div>
    </CardContent>
  </Card>
</template>
