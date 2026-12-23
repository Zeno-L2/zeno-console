<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { RouterLink } from 'vue-router'
import {
  Address,
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from 'nom-ui-vue'
import { TriangleAlertIcon } from '@lucide/vue'
import { DomainCard, PauseBanner, TimeChallengeTable } from '@/components'
import { useNetwork, useSettlement } from '@/core'
import AdminActionForm from '@/components/AdminActionForm.vue'
import PausePanel from '@/components/PausePanel.vue'
import PauseTable from '@/components/PauseTable.vue'
import { TIMED_ACTIONS } from '@/core/admin-actions'
import { useAdmin } from '@/core/composables/useAdmin'
import type { TimedMethod } from '@/core/admin-actions'

const admin = useAdmin()
const settlement = useSettlement()
const network = useNetwork()
const selected = ref<TimedMethod>('SetPeripheryConfig')
const action = computed(() => TIMED_ACTIONS.find((a) => a.method === selected.value) ?? TIMED_ACTIONS[0])

/** What the last send was. Its outcome stays on the page when another change is chosen. */
const lastTitle = computed(() => {
  const last = admin.lastSender.value
  return last === 'pause' ? 'Pause and resume' : TIMED_ACTIONS.find((a) => a.method === last)?.title
})
/** The error of a send whose form is not on the page. */
const errorElsewhere = computed(() => {
  const last = admin.lastSender.value
  return last !== 'pause' && last !== selected.value ? admin.error.value : null
})

onMounted(() => settlement.loadOverview())

/** The action a pending challenge belongs to, from the method its key begins with. */
function openChallenge(methodName: string) {
  const method = methodName.split('/')[0] as TimedMethod
  if (TIMED_ACTIONS.some((a) => a.method === method)) selected.value = method
}
</script>

<template>
  <div class="space-y-6">
    <h2 class="text-2xl font-semibold tracking-tight">Administration</h2>

    <Alert v-if="!admin.isAdmin.value" variant="destructive" data-slot="admin-denied">
      <TriangleAlertIcon />
      <div>
        <AlertTitle>This area is for the network administrator</AlertTitle>
        <AlertDescription>
          <template v-if="admin.administrator.value === null">
            The console does not know Settlement's administrator on chain {{ network.nodeChainId.value ?? 'unknown' }},
            so it sends no administrator change.
          </template>
          <template v-else>
            Connect the wallet account <Address :address="admin.administrator.value" wrap />. Settlement accepts
            administrator changes only from it.
          </template>
        </AlertDescription>
      </div>
    </Alert>

    <template v-else>
      <Alert data-slot="admin-signer">
        <TriangleAlertIcon />
        <div>
          <AlertTitle>Check the signer before you approve</AlertTitle>
          <AlertDescription>
            Approve each send only when the wallet's approval window shows
            <Address :address="admin.administrator.value ?? ''" wrap />.
            The console sends nothing while another account is connected, and stops when the wallet reports another signer.
          </AlertDescription>
        </div>
      </Alert>

      <PauseBanner :pause="settlement.pause.value" :frontier-height="settlement.frontierHeight.value" />

      <Card>
        <CardHeader><CardTitle>Pending time challenges</CardTitle></CardHeader>
        <CardContent>
          <TimeChallengeTable :challenges="settlement.challenges.value" :frontier-height="settlement.frontierHeight.value">
            <template #actions="{ challenge }">
              <Button size="xs" variant="outline" @click="openChallenge(challenge.methodName)">Open</Button>
            </template>
          </TimeChallengeTable>
        </CardContent>
      </Card>

      <div class="grid gap-6 lg:grid-cols-2">
        <DomainCard v-for="d in settlement.domains.value" :key="d.domainId" :domain="d" />
      </div>

      <Card>
        <CardHeader><CardTitle>Pause</CardTitle></CardHeader>
        <CardContent>
          <PauseTable
            v-if="settlement.pause.value"
            :pause="settlement.pause.value"
            :domain-ids="settlement.domains.value.map((d) => d.domainId)"
            :frontier-height="settlement.frontierHeight.value"
            :cooldown="network.rules.value?.pauseCooldown ?? null"
          />
        </CardContent>
      </Card>

      <PausePanel />

      <div class="space-y-3">
        <p class="text-ledger text-muted-foreground">Time-challenged changes</p>
        <Select :model-value="selected" @update:model-value="selected = $event as TimedMethod">
          <SelectTrigger><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem v-for="a in TIMED_ACTIONS" :key="a.method" :value="a.method">{{ a.title }}</SelectItem>
          </SelectContent>
        </Select>
        <AdminActionForm :action="action" />
      </div>

      <div v-if="admin.lastHash.value || errorElsewhere" class="space-y-1 text-sm" data-slot="admin-sent">
        <p class="font-medium">{{ lastTitle }}</p>
        <p v-if="errorElsewhere" role="alert" class="text-destructive">{{ errorElsewhere }}</p>
        <p v-if="admin.lastHash.value">
          {{ admin.error.value ? (admin.lastRefused.value ? 'Published, refused:' : 'Published, result unknown:') : 'Sent.' }}
          <RouterLink :to="`/tx/${admin.lastHash.value}`" class="font-mono text-xs break-all underline">{{ admin.lastHash.value }}</RouterLink>
        </p>
      </div>
    </template>
  </div>
</template>
