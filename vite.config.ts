import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import tailwindcss from '@tailwindcss/vite'
import { resolve } from 'path'
import { nodePolyfills } from 'vite-plugin-node-polyfills'

export default defineConfig({
  plugins: [
    vue(),
    tailwindcss(),
    // No plugin-level globals: they are injected into every module, and the
    // linked packages cannot resolve the plugin's shims. main.ts sets the
    // three globals the SDK needs instead.
    nodePolyfills({
      include: ['crypto', 'buffer', 'stream', 'util'],
      globals: { Buffer: false, global: false, process: false },
    }),
  ],
  resolve: {
    alias: {
      '@': resolve(__dirname, './src'),
    },
    // One copy of vue must serve the app and nom-ui-vue, or
    // injection and reactivity break.
    dedupe: ['vue', 'vue-router'],
  },
  optimizeDeps: {
    esbuildOptions: {
      define: {
        global: 'globalThis',
      },
    },
    exclude: ['znn-typescript-sdk', 'zeno-client', 'nom-ui-vue'],
    // An excluded package's own CommonJS dependencies are still
    // pre-bundled, since a browser cannot import them as they are.
    // rpc-websockets brings eventemitter3.
    include: ['znn-typescript-sdk > bech32', 'znn-typescript-sdk > rpc-websockets'],
  },
  worker: {
    format: 'es',
  },
})
