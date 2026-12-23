<script setup lang="ts">
import { computed, reactive, ref, shallowRef, watch } from 'vue'
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Field,
  FieldDescription,
  FieldLabel,
  Input,
} from 'nom-ui-vue'
import { settlement } from 'znn-typescript-sdk'
import { TriangleAlertIcon } from '@lucide/vue'
import { canExecute, delayText } from '@/core/admin-actions'
import { useAdmin } from '@/core/composables/useAdmin'
import type { Evaluation } from '@/core/composables/useAdmin'
import type { AdminAction } from '@/core/admin-actions'

const props = defineProps<{ action: AdminAction }>()
const emit = defineEmits<{ sent: [hash: string] }>()

const admin = useAdmin()
const texts = reactive<Record<string, string>>({})
/** What the form said when its running send began. Meanwhile it says nothing of a next send. */
const sending = shallowRef<Evaluation | null>(null)

function reset() {
  for (const key of Object.keys(texts)) delete texts[key]
  for (const f of props.action.fields) texts[f.key] = f.default ?? ''
  sending.value = null
}
watch(() => props.action, reset, { immediate: true })

const evaluation = computed(() => sending.value ?? admin.evaluate(props.action, { ...texts }))
const state = computed(() => evaluation.value.state)
const effect = computed(() => evaluation.value.effect)
const blocked = computed(() => evaluation.value.blocked)
const executable = computed(() => state.value !== null && canExecute(state.value) && blocked.value === null)
/** True while a send would fail: the proposal is not due, or Settlement refuses the values. Also until the pending changes are read. */
const waiting = computed(() => state.value === null || state.value.kind === 'pending' || blocked.value !== null)
const different = computed(() => state.value?.kind === 'different')

/** The executors that keep Settlement from taking a new domain with one proposer. Those of inactive pillars do not count there. */
const activeExecutors = computed(() => admin.executors.value.filter((e) => e.status === settlement.ExecutorStatus.ACTIVE).length)
const singleRefused = computed(
  () => effect.value?.registers === true && texts.proposerPolicy === String(settlement.ProposerPolicy.SINGLE) && activeExecutors.value > 1
)

// What a RegisterDomain send does depends on the domain's stored
// record, and for a new domain on the one before it. The watch reads
// what the cache lacks, and again after a send empties the cache.
watch(
  () => [evaluation.value, admin.records.value] as const,
  () => {
    if (props.action.method !== 'RegisterDomain' || state.value === null || evaluation.value.effect !== null) return
    const domainId = Number(texts.domainId)
    // A read that fails changes no record, so it is not made again at once.
    void admin.loadRecord(admin.records.value.has(domainId) ? domainId - 1 : domainId)
  },
  { immediate: true }
)

/** Loads the values last sent for the same key, since the chain keeps only their hash. */
async function loadSaved() {
  const key = evaluation.value.key
  if (!key) return
  const saved = await admin.saved(key)
  if (saved) Object.assign(texts, saved.texts)
}

/** True while this form's own send runs. `admin.isSending` is shared with the pause panel. */
const submitting = computed(() => sending.value !== null)

/** The evaluation the last accepted send began with, until the values change. */
const done = ref<Evaluation | null>(null)
watch(texts, () => (done.value = null))

/** What that send did. A proposal shows by its countdown. */
const outcome = computed(() => {
  const by = done.value
  if (by?.effect?.registers) return 'Settlement registered the domain.'
  // A proposal that lapsed at the last moment starts anew instead, and is pending again.
  if (by?.state?.kind === 'ready') return state.value?.kind === 'none' ? 'Settlement applied the change.' : null
  if (by?.effect == null || by.effect.status === null) return null
  return `Settlement changed the status.${by.effect.challenge ? ' The runtime config waits for the delay.' : ''}`
})

async function submit() {
  const began = evaluation.value
  const values = { ...texts }
  done.value = null
  sending.value = began
  try {
    await admin.send(props.action, values)
  } finally {
    sending.value = null
  }
  if (!admin.lastHash.value || admin.error.value) return
  if (JSON.stringify(texts) === JSON.stringify(values)) done.value = began
  emit('sent', admin.lastHash.value)
}

const label = computed(() => {
  if (state.value?.kind === 'ready') return 'Execute'
  if (effect.value?.registers) return 'Register the domain'
  if (effect.value && effect.value.status !== null && !effect.value.challenge) return 'Change the status'
  return different.value ? 'Replace the pending proposal' : 'Propose'
})
</script>

<template>
  <Card data-slot="admin-action">
    <CardHeader>
      <CardTitle>{{ action.title }}</CardTitle>
      <CardDescription>{{ action.description }}</CardDescription>
      <p class="text-sm text-muted-foreground">{{ delayText(action) }}</p>
    </CardHeader>
    <CardContent class="space-y-6">
      <div class="grid gap-4 sm:grid-cols-2">
        <Field v-for="f in action.fields" :key="f.key">
          <FieldLabel :for="`a-${f.key}`">{{ f.label }}</FieldLabel>
          <Input
            :id="`a-${f.key}`"
            v-model="texts[f.key]"
            :placeholder="f.placeholder"
            :class="f.type === 'hash' || f.type === 'address' || f.type === 'hex' ? 'font-mono' : undefined"
          />
          <FieldDescription v-if="f.help">{{ f.help }}</FieldDescription>
        </Field>
      </div>

      <p v-if="evaluation.problem" class="text-sm text-muted-foreground" data-slot="admin-problem">{{ evaluation.problem }}</p>
      <p v-else-if="state === null" class="text-sm text-muted-foreground" data-slot="admin-unread">
        The console has not read yet which changes are pending, so it cannot tell what a send does.
      </p>

      <Badge v-if="outcome" variant="success" data-slot="admin-done">{{ outcome }}</Badge>

      <div v-if="state && !(outcome && state.kind === 'none')" class="space-y-3" data-slot="admin-state">
        <Badge v-if="state.kind === 'none'" variant="secondary">Nothing pending</Badge>
        <Badge v-else-if="state.kind === 'pending'" variant="pending">
          Pending, {{ state.remaining }} momentums to go, valid before height {{ state.expiresAtHeight }}
        </Badge>
        <Badge v-else-if="state.kind === 'ready' && blocked === null" variant="success">
          Ready to execute before height {{ state.expiresAtHeight }}
        </Badge>
        <Badge v-else-if="state.kind === 'ready'" variant="warning">
          Due, but Settlement would not apply it as proposed
        </Badge>
        <Badge v-else-if="state.kind === 'lapsed'" variant="warning">Lapsed at height {{ state.expiresAtHeight }}</Badge>
        <Badge v-else variant="warning">A different proposal is pending</Badge>

        <Alert v-if="effect?.registers && blocked === null" variant="destructive" data-slot="admin-at-once">
          <TriangleAlertIcon />
          <div>
            <AlertTitle>This send registers the domain at once</AlertTitle>
            <AlertDescription>
              There is no delay and no second send. The domain's runtime kind, genesis state root and
              proposer policy can never change afterwards.
              <template v-if="singleRefused">
                Settlement refuses the policy {{ settlement.ProposerPolicy.SINGLE }}, a single proposer, while more than one
                executor is active. {{ activeExecutors }} are registered as active.
              </template>
            </AlertDescription>
          </div>
        </Alert>
        <Alert
          v-else-if="effect && effect.status !== null && blocked === null && state.kind !== 'pending' && state.kind !== 'ready'"
          variant="destructive"
          data-slot="admin-at-once"
        >
          <TriangleAlertIcon />
          <div>
            <AlertTitle>
              This send {{ effect.status === settlement.DomainStatus.PAUSED ? 'pauses' : 'activates' }} the domain at once
            </AlertTitle>
            <AlertDescription>
              The status does not wait for the delay.<template v-if="effect.challenge"> The runtime config does.</template>
            </AlertDescription>
          </div>
        </Alert>
        <Alert v-if="state.kind === 'none' && effect?.challenge && effect.status === null && blocked === null">
          <AlertTitle>The send succeeds with no visible change</AlertTitle>
          <AlertDescription>
            A first send only records the proposal's hash. The change applies when you send the same
            values again after the delay.
          </AlertDescription>
        </Alert>
        <p v-if="effect === null" class="text-sm text-muted-foreground" data-slot="admin-blocked">{{ blocked }}</p>
        <Alert v-else-if="blocked !== null && !outcome" variant="destructive" data-slot="admin-blocked">
          <TriangleAlertIcon />
          <AlertDescription>{{ blocked }}</AlertDescription>
        </Alert>
        <Alert v-if="state.kind === 'lapsed' && effect?.challenge">
          <AlertDescription>Sending these values starts a new challenge.</AlertDescription>
        </Alert>
        <Alert v-if="state.kind === 'different' && effect?.challenge" variant="destructive">
          <TriangleAlertIcon />
          <div>
            <AlertTitle>These values differ from the pending proposal</AlertTitle>
            <AlertDescription>
              Sending them restarts the challenge. To execute the pending proposal, enter its exact
              values. Its hash is
              <span class="font-mono text-xs break-all">{{ state.pendingHash }}</span>.
            </AlertDescription>
          </div>
        </Alert>
      </div>

      <p v-if="admin.error.value && admin.lastSender.value === action.method" role="alert" class="text-sm text-destructive">{{ admin.error.value }}</p>
    </CardContent>
    <CardFooter class="justify-between">
      <Button variant="outline" :disabled="!evaluation.key" @click="loadSaved">Load saved values</Button>
      <Button :disabled="evaluation.problem !== null || waiting || (state?.kind === 'ready' && !executable) || admin.isSending.value" @click="submit">
        {{ submitting ? 'Waiting for wallet and Settlement' : label }}
      </Button>
    </CardFooter>
  </Card>
</template>
