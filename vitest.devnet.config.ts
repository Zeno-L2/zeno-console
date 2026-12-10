import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import vue from '@vitejs/plugin-vue'

// The devnet suite: it drives the console's composables in Node against
// a running zeno-devnet. It never runs in `npm test`.
export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
    dedupe: ['vue', 'vue-router'],
  },
  test: {
    environment: 'node',
    setupFiles: ['./vitest.setup.ts', './test/devnet/window.ts'],
    include: ['test/devnet/*.devnet.ts'],
    testTimeout: 60 * 60 * 1000,
    hookTimeout: 60 * 60 * 1000,
    fileParallelism: false,
  },
})
