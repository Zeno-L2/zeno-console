<script setup lang="ts">
import { computed, ref } from 'vue'
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Checkbox,
  Field,
  FieldLabel,
  Input,
  Label,
  RadioGroup,
  RadioGroupItem,
} from 'nom-ui-vue'
import { settlement } from 'znn-typescript-sdk'
import type { SettlementPauseState } from 'znn-typescript-sdk'
import { TriangleAlertIcon } from '@lucide/vue'
import { useNetwork, useSettings, useSettlement } from '@/core'
import { useAdmin } from '@/core/composables/useAdmin'
import { domainPhase, phaseOf } from '@/core/pause'

const admin = useAdmin()
const network = useNetwork()
const onChain = useSettlement()
const { settings } = useSettings()

const target = ref<'global' | 'domain'>('domain')
const domainText = ref(String(settings.value.domainId))
const scope = ref<'submit' | 'relay'>('submit')
const confirmed = ref(false)
/** True while this panel's own send runs. `admin.isSending` is shared with the time-challenged forms. */
const pausing = ref(false)

const scopeValue = computed(() =>
  scope.value === 'submit' ? settlement.PauseScope.PAUSE_SUBMIT : settlement.PauseScope.PAUSE_RELAY
)
const domainId = computed(() => (/^\d+$/.test(domainText.value) ? Number(domainText.value) : null))
const targetGiven = computed(() => target.value === 'global' || domainId.value !== null)
/** Only a relay pause needs the confirmation. A resume ends the harm it warns of. */
const canPause = computed(() => targetGiven.value && (scope.value !== 'relay' || confirmed.value))

/**
 * What Settlement would refuse now, by the pause state the page last
 * read. It disables nothing: that state may be old, and a pause must
 * stay possible in an emergency.
 */
const note = computed(() => {
  const state = onChain.pause.value
  if (!state || !targetGiven.value) return null
  const phaseIn = (p: SettlementPauseState | null | undefined) => {
    const [paused, end] = scope.value === 'submit' ? [p?.submitPaused, p?.submitEndHeight] : [p?.relayPaused, p?.relayEndHeight]
    return phaseOf(paused ?? false, end ?? 0, onChain.frontierHeight.value, network.rules.value?.pauseCooldown ?? null)
  }
  const every = phaseIn(state.global)
  const own = target.value === 'global' ? every : phaseIn(state.domains.find((d) => d.domainId === domainId.value))
  if (target.value === 'domain' && every.kind === 'paused') {
    return `Every domain is paused until height ${every.until} at the latest. Only a resume of every domain ends that pause.`
  }
  if (own.kind === 'paused') return `Paused until height ${own.until} at the latest. A resume ends it now.`
  const both = domainPhase(every, own)
  return both.kind === 'cooldown' ? `Settlement refuses a new pause before height ${both.until}, the end of the cooldown after the last one.` : null
})

async function apply(active: boolean) {
  pausing.value = true
  try {
    await admin.pause({
      domainId: target.value === 'global' ? 0 : (domainId.value as number),
      isGlobal: target.value === 'global',
      scope: scopeValue.value,
      active,
    })
  } finally {
    pausing.value = false
  }
}
</script>

<template>
  <Card data-slot="pause-panel">
    <CardHeader>
      <CardTitle>Pause and resume</CardTitle>
      <CardDescription>Applies at once. It is not time-challenged.</CardDescription>
    </CardHeader>
    <CardContent class="space-y-6">
      <Field>
        <FieldLabel>Target</FieldLabel>
        <RadioGroup v-model="target">
          <div class="flex items-center gap-2">
            <RadioGroupItem id="t-domain" value="domain" />
            <Label for="t-domain">One domain</Label>
          </div>
          <div class="flex items-center gap-2">
            <RadioGroupItem id="t-global" value="global" />
            <Label for="t-global">Every domain</Label>
          </div>
        </RadioGroup>
      </Field>
      <Field v-if="target === 'domain'">
        <FieldLabel for="pause-domain">Domain id</FieldLabel>
        <Input id="pause-domain" v-model="domainText" numeric />
      </Field>
      <Field>
        <FieldLabel>What</FieldLabel>
        <RadioGroup v-model="scope">
          <div class="flex items-center gap-2">
            <RadioGroupItem id="s-submit" value="submit" />
            <Label for="s-submit">Batch submission</Label>
          </div>
          <div class="flex items-center gap-2">
            <RadioGroupItem id="s-relay" value="relay" />
            <Label for="s-relay">Relay</Label>
          </div>
        </RadioGroup>
      </Field>

      <Alert v-if="scope === 'relay'" variant="destructive" data-slot="relay-warning">
        <TriangleAlertIcon />
        <div>
          <AlertTitle>Pausing relay halts withdrawal release and fee settlement</AlertTitle>
          <AlertDescription>Reserve it for an active asset-safety exploit.</AlertDescription>
          <div class="mt-3 flex items-center gap-2">
            <Checkbox id="relay-confirm" v-model="confirmed" />
            <Label for="relay-confirm">I understand</Label>
          </div>
        </div>
      </Alert>

      <p v-if="note" class="text-sm text-muted-foreground" data-slot="pause-note">{{ note }}</p>
      <p v-if="admin.error.value && admin.lastSender.value === 'pause'" role="alert" class="text-sm text-destructive">{{ admin.error.value }}</p>
      <p v-if="pausing" data-slot="pause-waiting" class="text-sm text-muted-foreground">Waiting for the wallet, then for Settlement to show the change.</p>

      <div class="flex flex-wrap gap-3">
        <Button variant="destructive" :disabled="!canPause || admin.isSending.value" @click="apply(true)">Pause</Button>
        <Button variant="outline" :disabled="!targetGiven || admin.isSending.value" @click="apply(false)">Resume</Button>
      </div>
    </CardContent>
  </Card>
</template>
