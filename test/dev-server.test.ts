// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import type { ViteDevServer } from 'vite'
import { afterAll, beforeAll, expect, it } from 'vitest'

const root = fileURLToPath(new URL('..', import.meta.url))
let cacheDir: string
let server: ViteDevServer

beforeAll(async () => {
  cacheDir = mkdtempSync(join(tmpdir(), 'console-vite-'))
  server = await createServer({
    root,
    configFile: join(root, 'vite.config.ts'),
    cacheDir,
    logLevel: 'silent',
    // Requests Vite starts by itself would keep close() waiting.
    server: {
      middlewareMode: true,
      hmr: false,
      ws: false,
      watch: null,
      preTransformRequests: false,
    },
  })
}, 60_000)

afterAll(async () => {
  await server?.close()
  rmSync(cacheDir, { recursive: true, force: true })
})

/** The modules a served module imports: its static imports, and an app module's lazy pages. */
function importsOf(url: string, code: string): string[] {
  const found = [
    ...code.matchAll(/^\s*(?:import|(?:import|export)\b[^'"();]*?\bfrom)\s*["']([^"']+)["']/gm),
  ]
  if (url.startsWith('/src/')) found.push(...code.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g))
  return found.map((m) => m[1])
}

// `npm run dev` serves each module by itself. A browser cannot import from a CommonJS file, so
// one that is not pre-bundled leaves the whole page blank. `npm run build` does not show this.
it('serves no CommonJS file to the browser', async () => {
  const commonJs: string[] = []
  const seen = new Set(['/src/main.ts'])
  const queue: [url: string, importer: string][] = [['/src/main.ts', 'index.html']]
  for (const [url, importer] of queue) {
    // Pre-bundled dependencies and Vite's own modules (/@id/, /@vite/) are ES modules.
    if (url.includes('/deps/') || /^\/@(id|vite)\//.test(url) || /\.css($|\?)/.test(url)) continue
    const code = (await server.transformRequest(url))?.code ?? ''
    if (!/^\s*(?:import|export)\b/m.test(code) && /\bexports\b/.test(code))
      commonJs.push(`${url} (from ${importer})`)
    for (const next of importsOf(url, code)) {
      if (!next.startsWith('/') || seen.has(next)) continue
      seen.add(next)
      queue.push([next, url])
    }
  }
  expect(seen.size).toBeGreaterThan(500)
  expect(commonJs).toEqual([])
}, 120_000)
