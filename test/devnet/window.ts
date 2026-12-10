import { KeyStore } from 'znn-typescript-sdk'
import { KeyWallet } from './key-wallet'

// A setup file runs before the suite's static imports, so the
// composables that read `window.zenon` run in Node. With no mnemonic it
// installs nothing and the suite is skipped.
const mnemonic = process.env.ZENO_DEVNET_MNEMONIC
if (mnemonic) {
  const scope = globalThis as unknown as { window: unknown }
  scope.window = globalThis
  const node = process.env.ZENO_DEVNET_NODE ?? 'ws://127.0.0.1:35998'
  ;(globalThis as unknown as { zenon: KeyWallet }).zenon = new KeyWallet(
    KeyStore.fromMnemonic(mnemonic).getKeyPair(8),
    node
  )
}
