# AGENTS.md: zeno-console

One Vue app, Zeno Console, for the Zeno L2 on Zenon. Anyone reads the chain without a wallet. With a wallet connected, the app also deploys, calls and manages WASM contracts, handles withdrawals and gives the network administrator an area for the admin methods.

## Rules

- The app holds no keys and has no wallet code. It builds unsigned `AccountBlockTemplate`s with `znn-typescript-sdk` and asks the user's browser wallet to sign and publish them through the injected provider (`window.zenon`, `znn_*` requests).
- Follow `nom-rpc-browser`'s architecture: service classes in `core/*-service.ts` with `getInstance()` singletons, composables in `core/composables/use*.ts` over module-level `ref`s, pages in `pages/`, components in `components/`. No Pinia or Vuex.
- Follow the design system exactly (`nom-ui-vue/docs/brand-guidelines.md`): `Address` for addresses and hashes, `Amount` for amounts, semantic tokens only, plasma on one primary action, `text-ledger` labels, Lucide icons, both themes.
- Add a missing generic component to `nom-ui-vue`, never an ad hoc copy here.
- The wallet adapter (`core/wallet-provider-service.ts`) loads only through `loadWallet()` in `core/wallet-loader.ts`, so a visitor who never connects downloads none of it. Lint enforces this (`app/lazy-wallet`). A startup `restore()` runs only behind the `zeno-wallet-connected` flag and never prompts.

## Layout

```
<repo root>
  package.json, tsconfig.json, vite.config.ts, vitest.config.ts, vitest.setup.ts,
  eslint.config.js, index.html, public/, docs/
  src/
    App.vue, main.ts, nav.ts, router.ts, style.css
    config.ts, types/index.ts
    core/            services and composables (index.ts and composables/index.ts are barrels)
    components/      components (index.ts is the barrel of the shared components)
    pages/
  test/              helpers, replay client, RPC fixtures
```

Import rules:

1. Import write modules (wallet, settlement writes, deploy, withdrawal, admin, local runner, and their composables and components) by their path, never through the `@/core` barrel. Rollup keeps a barrel's module-level `ref()` calls, so a barrel re-export pulls write code into every page that imports `@/core`. The barrels hold the read modules only.
2. Modules under `src/core/` import their siblings by relative path and constants from `@/config`. No module under `src/core/` imports the `@/core` barrel.

## Commands

```bash
npm install
npm run dev                # the app on :5173
npm run build              # typecheck, then vite build
npm run typecheck          # vue-tsc
npm run lint               # ESLint (TypeScript + Vue)
npm test                   # Vitest
npm run format             # Prettier
```

Run `npm run typecheck`, `npm run lint` and `npm test` after every change.

## Git dependencies

`znn-typescript-sdk` and `zeno-client` are not published to npm, so `package.json` installs each from a pinned GitHub commit: `digitalSloth/znn-typescript-sdk` and `Zeno-L2/zeno-client-ts`. `npm install` runs the `prepare` scripts of `znn-typescript-sdk` and `zeno-client`, which build their `dist/`. `nom-ui-vue` installs from the npm registry. It ships built components in `dist/` and its source in `src/`, which `src/style.css` scans for Tailwind classes. Its dependencies install beside the app's own, and it uses the app's Vue.

To move a dependency to another commit, change the commit in `package.json` and run `npm install`. To try an unpushed change in a sibling checkout, run `npm install ../zeno-client-ts` (or the other checkout's path), and restore the pinned spec before committing.

Gotcha: run a single test file with `npx vitest run <file>` from the repo root.
Gotcha: test/fixtures/gateway-go.json is written only by zeno-executor's TestDumpGatewaySdkFixture (GATEWAY_SDK_FIXTURE_OUT=<absolute path> go test ./internal/gateway -run TestDumpGatewaySdkFixture -count=1, in the executor checkout); after re-recording, set its SHA-256 and the executor commit in test/fixtures.test.ts FIXTURES.
Gotcha: `StubProvider` answers `sendAccountBlock` with `{ hash, address: results.getAccounts[0], height: 1 }` unless `results` has a `sendAccountBlock` key (even `undefined`); a replacement reply needs a hash and a height as well as the signer as `address`, or `WalletProviderService.send` fails it.
Gotcha: a test that sends through the real wallet adapter stubs its node reads with `stubNodeReads` (`src/core/composables/call-test-helpers.ts`; `connectWallet` calls it). Without it the adapter reads the chain and the published block from a live node.
Gotcha: tests run with the `MemoryStorage` from `vitest.setup.ts` as `localStorage`, and spreading it (`{ ...localStorage }`) lists none of its entries; a test that checks what the console stores walks `localStorage.key(i)` and `getItem` instead.

## Conventions

- No semicolons, single quotes, 100 columns (Prettier). Named exports.
- Vite config sets the polyfill plugin's `globals` to false. `main.ts` sets `Buffer`, `global` and `process` instead, because the linked packages cannot resolve the plugin's shims.
- Tests use Vitest with happy-dom. `vitest.setup.ts` at the root supplies an in-memory `localStorage`.
- A gateway u64 (batch ids, input indexes, gas, momentum height and time, plasma limits, sizes, quotas) is a bigint in zeno-client's types and a decimal string on the wire. A test that serves JSON to the real GatewayClient writes it as a decimal string; a test that hands a client-typed value to the console writes a bigint. test/replay-client.ts has wire and decoded for the two directions.
- Branches are `feature/<short-description>`. Commits are `feat|fix|chore|docs|test: lower case sentence` plus a body. Never commit to `main`.
