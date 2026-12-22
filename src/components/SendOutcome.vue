<script setup lang="ts">
import { RouterLink } from 'vue-router'

/** The error of a send, or the link to it. */
defineProps<{ error: string | null; hash: string | null }>()
</script>

<template>
  <p v-if="error" role="alert" class="text-sm text-destructive">{{ error }}</p>
  <p v-if="hash" class="text-sm" data-slot="manage-sent">
    Sent.
    <RouterLink :to="`/tx/${hash}`" class="font-mono text-xs break-all underline">{{ hash }}</RouterLink>
  </p>
</template>
