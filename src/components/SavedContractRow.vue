<script setup lang="ts">
import { nextTick, ref } from 'vue'
import { RouterLink } from 'vue-router'
import { Address, Badge, Button, Input, TableCell, TableRow } from 'nom-ui-vue'
import { PencilIcon, Trash2Icon } from '@lucide/vue'
import { ContractRegistryService } from '@/core'
import type { RegisteredContract } from '@/core/contract-registry-service'

/** A contract saved in this browser, with its name to change and a way to take it off the list. */
const props = defineProps<{ contract: RegisteredContract }>()
const emit = defineEmits<{ changed: [] }>()

const mode = ref<'show' | 'rename' | 'remove'>('show')
const name = ref('')
const input = ref<InstanceType<typeof Input> | null>(null)

async function startRename() {
  name.value = props.contract.name ?? ''
  mode.value = 'rename'
  await nextTick()
  ;(input.value?.$el as HTMLInputElement | undefined)?.focus()
}

async function rename() {
  const next = name.value.trim()
  if (!next) return
  await ContractRegistryService.getInstance().rename(props.contract.domainId, props.contract.contractId, next)
  mode.value = 'show'
  emit('changed')
}

async function remove() {
  await ContractRegistryService.getInstance().remove(props.contract.domainId, props.contract.contractId)
  emit('changed')
}
</script>

<template>
  <TableRow v-if="mode === 'remove'" data-slot="saved-contract">
    <TableCell colspan="4" class="whitespace-normal">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <p>
          Remove {{ contract.name ?? 'the contract' }}
          <Address :address="contract.contractId" :copy="false" class="align-baseline" /> from this browser? The contract
          itself stays.
        </p>
        <div class="flex gap-2">
          <Button size="sm" variant="destructive" @click="remove">Remove</Button>
          <Button size="sm" variant="outline" @click="mode = 'show'">Keep</Button>
        </div>
      </div>
    </TableCell>
  </TableRow>
  <TableRow v-else data-slot="saved-contract">
    <TableCell>
      <form v-if="mode === 'rename'" class="flex items-center gap-2" @submit.prevent="rename">
        <Input ref="input" v-model="name" aria-label="Name" maxlength="64" class="h-8 w-40" @keydown.esc="mode = 'show'" />
        <Button type="submit" size="sm" :disabled="!name.trim()">Save</Button>
        <Button type="button" size="sm" variant="outline" @click="mode = 'show'">Cancel</Button>
      </form>
      <template v-else>{{ contract.name ?? 'Unnamed' }}</template>
    </TableCell>
    <TableCell>
      <RouterLink :to="`/contracts/${contract.domainId}/${contract.contractId}`" class="underline">
        <Address :address="contract.contractId" :copy="false" />
      </RouterLink>
    </TableCell>
    <TableCell>
      <Badge :variant="contract.iface ? 'success' : contract.interfaceCleared ? 'warning' : 'secondary'">
        {{ contract.iface ? 'Loaded' : contract.interfaceCleared ? 'Re-import' : 'None' }}
      </Badge>
    </TableCell>
    <TableCell>
      <div class="flex justify-end">
        <Button variant="ghost" size="icon-sm" aria-label="Rename" @click="startRename"><PencilIcon /></Button>
        <Button variant="ghost" size="icon-sm" aria-label="Remove from this browser" @click="mode = 'remove'"><Trash2Icon /></Button>
      </div>
    </TableCell>
  </TableRow>
</template>
