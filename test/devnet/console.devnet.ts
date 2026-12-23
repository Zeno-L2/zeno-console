import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { computed, ref } from 'vue'
import { Hash, KeyStore, Zenon } from 'znn-typescript-sdk'
import { parseInterface } from 'zeno-client'
import type { ContractInterface } from 'zeno-client'
import { GatewayService } from '@/core/gateway-service'
import { InterfaceResolver, knownInterfaces } from '@/core/interface-resolver'
import { useBatch } from '@/core/composables/useBatch'
import { useContract } from '@/core/composables/useContract'
import { useContractCall } from '@/core/composables/useContractCall'
import { useContractManage } from '@/core/composables/useContractManage'
import { useDeploy } from '@/core/composables/useDeploy'
import { useDomainHeads } from '@/core/composables/useDomainHeads'
import { useNetwork } from '@/core/composables/useNetwork'
import { useSettings } from '@/core/composables/useSettings'
import { useTxTracker } from '@/core/composables/useTxTracker'
import { useWalletProvider } from '@/core/composables/useWalletProvider'
import { useWithdrawals } from '@/core/composables/useWithdrawals'
import { SettlementService } from '@/core/settlement-service'
import { createWithdrawalService } from '@/core/withdrawal-service'
import type { WithdrawalService } from '@/core/withdrawal-service'
import { isFailedCheck, verificationState } from '@/core/verification'
import { assetIdOf } from './assets'
import { deployedContractIds } from './deployer-contracts'
import { EXECUTORS, executorHealth, startExecutors, stopExecutors } from './executors'
import { startLyingGateway, NOT_LIED } from './lying-gateway'
import { KeyWallet } from './key-wallet'
import { receiveOutcome, sendSigner } from './receive-outcome'
import { releaseWaitMs } from './release-wait'
import { until } from './waits'

// The environment the suite needs. With any of it unset every step is
// skipped, and the suite's title names the missing variables.
const mnemonic = process.env.ZENO_DEVNET_MNEMONIC
const artifacts = process.env.ZENO_CONTRACT_ARTIFACTS
const missing = [
  mnemonic ? '' : 'ZENO_DEVNET_MNEMONIC',
  artifacts ? '' : 'ZENO_CONTRACT_ARTIFACTS',
].filter((name) => name !== '')

const GATEWAY = process.env.ZENO_DEVNET_GATEWAY ?? 'http://127.0.0.1:35999'
const NODE = process.env.ZENO_DEVNET_NODE ?? 'ws://127.0.0.1:35998'
const TEN_MINUTES = 10 * 60 * 1000
const TWO_MINUTES = 2 * 60 * 1000
const DOMAIN = 1
const ZNN = 'zts1znnxxxxxxxxxxxxx9z4ulx'

const ledger = () => Zenon.getInstance().ledger

/**
 * The refusal of a call encoded at Finalized while latest runs other
 * code.
 */
const OTHER_CODE = 'other code at the latest tag'

/** The quota one balance leaf of the vault takes, in bytes. */
const VAULT_BALANCE_BYTES = 96n

const moduleFile = (name: string, bytes: Buffer) => new File([new Uint8Array(bytes)], name, { type: 'application/wasm' })

// Each step skips itself at run time when the environment is absent, so
// `vitest list` still collects every step.
const step = (name: string, run: () => Promise<void> | void) =>
  it(name, async (context) => {
    if (missing.length > 0) context.skip(`${missing.join(' and ')} unset`)
    await run()
  })

describe(
  missing.length > 0 ? `console against the devnet (skipped: ${missing.join(', ')} unset)` : 'console against the devnet',
  () => {
    let proxy: Awaited<ReturnType<typeof startLyingGateway>>
    let wallet: KeyWallet
    let accountEight = ''
    let accountNine = ''
    let counterId = ''
    let vaultId = ''
    let incrementHash = ''
    let finalizeHash = ''
    let outboxId = ''
    let withdrawalDelay = 0
    let releaseWait = 0
    let service: WithdrawalService
    let batchId = 0n
    /** The executors a step stopped and has not started again. */
    let stopped: string[] = []
    let stoppedAt = ''
    let restartsBefore = 0

    const counterWasm = () => readFileSync(join(artifacts as string, 'counter/artifacts/counter.wasm'))
    const counterV2Wasm = () => readFileSync(join(artifacts as string, 'counter/artifacts/counter-v2.wasm'))
    const vaultWasm = () => readFileSync(join(process.cwd(), 'test/fixtures/vault.wasm'))
    const ifaceOf = (index: number) => knownInterfaces()[index] as ContractInterface

    /** The account's deployed contracts, newest first. */
    async function contractIds(address: string): Promise<string[]> {
      const client = await GatewayService.getInstance().client()
      return deployedContractIds(await (await client.contracts(DOMAIN)).contractsByDeployer(address))
    }

    /** The contract deployed after `before` was read. */
    async function newContract(address: string, before: string[]): Promise<string> {
      return until('the new contract in the deployer\'s list', TEN_MINUTES, async () =>
        (await contractIds(address)).find((id) => !before.includes(id)),
        { retryErrors: true }
      )
    }

    /** The Manage context of `c`, reading its current view. */
    function manageOf(c: ReturnType<typeof useContract>, contractId: string) {
      const view = computed(() => c.view.value?.result ?? null)
      return useContractManage({ domainId: ref(DOMAIN), contractId: ref(contractId), view, check: c.viewCheck, features: c.features })
    }

    /** Deploys `bytes` through useDeploy and waits for the submit. */
    async function deploy(bytes: Buffer, policy: 'IMMUTABLE' | 'OWNER_UPGRADEABLE', upgrade: string | null = null) {
      const d = useDeploy()
      d.reset()
      d.configureUpgrade(upgrade)
      await d.loadModule(moduleFile('module.wasm', bytes))
      if (!upgrade) {
        d.policy.value = policy
        if (policy === 'OWNER_UPGRADEABLE') d.owner.value = accountEight
      }
      await d.buildPlan(DOMAIN)
      await d.send()
      expect(d.phase.value, d.error.value ?? '').toBe('submitted')
      return d
    }

    beforeAll(async () => {
      // Runs after collection, so `vitest list` collects the suite with
      // the variables unset; every step then skips itself.
      if (missing.length > 0) return
      proxy = await startLyingGateway(GATEWAY)
      useSettings().settings.value = { ...useSettings().settings.value, gatewayUrl: proxy.url }
      GatewayService.getInstance().configure(proxy.url)
      wallet = (window as unknown as { zenon: KeyWallet }).zenon
      accountEight = (await wallet.getAccounts())[0]
      accountNine = KeyStore.fromMnemonic(mnemonic as string).getKeyPair(9).address.toString()
      await useNetwork().changeNode(NODE)
      await useNetwork().checkConnection()
      const domain = await SettlementService.getInstance().getDomain(DOMAIN)
      if (domain === null) throw new Error('Domain 1 is not registered on the devnet node.')
      withdrawalDelay = Number(domain.withdrawalDelay)
      releaseWait = releaseWaitMs(withdrawalDelay)
      const settlementReads = SettlementService.getInstance()
      service = createWithdrawalService({
        gateway: GatewayService.getInstance(),
        reads: {
          isOutboxProcessed: (id) => settlementReads.isOutboxProcessed(id),
          getReleaseQueue: (domainId, page, size) => settlementReads.getReleaseQueue(domainId, page, size),
          getPauseState: () => settlementReads.getPauseState(),
          getFrontierHeight: () => settlementReads.getFrontierHeight(),
          getBatch: (domainId, batchId) => settlementReads.getBatch(domainId, batchId),
        },
      })
      await useWalletProvider().connect()
    })

    afterAll(async () => {
      // A step that failed while the executors were stopped leaves
      // them to this hook.
      if (stopped.length > 0) {
        const names = stopped
        stopped = []
        try {
          startExecutors(names)
          process.stdout.write(`afterAll started ${names.join(', ')}\n`)
        } finally {
          await proxy?.close()
        }
        return
      }
      await proxy?.close()
    })

    step('H1 deploys the counter, shows it verified, and keeps the owner gate and the call under lies', async () => {
      const before = await contractIds(accountEight).catch(() => [])
      const d = await deploy(counterWasm(), 'OWNER_UPGRADEABLE')
      const steps = d.journal.value?.steps ?? []
      finalizeHash = steps[steps.length - 1]?.hash ?? ''
      expect(finalizeHash).not.toBe('')
      counterId = await newContract(accountEight, before)
      const c = useContract(counterId, { domainId: DOMAIN, domainStatus: ref(null) })
      await until('a verified counter view', TEN_MINUTES, async () => {
        await c.load()
        return c.view.value?.check.rootChecked === true
      })
      expect(c.checkedCodeHash.value).toBe(ifaceOf(1).code_hash)
      expect(c.ifaceSource.value).toBe('code')
      const manage = () => manageOf(c, counterId)
      expect(manage().available.value).toMatchObject({ ownership: true, upgrade: true })

      // A lie on the contract read: the reload fails its check and
      // the owner actions go.
      proxy.lie('zeno_read')
      await c.load()
      expect(c.failedCheck.value).toBe(true)
      expect(c.viewCheck.value).toBeNull()
      expect(c.checkedCodeHash.value).toBeNull()
      expect(manage().available.value).toMatchObject({ ownership: false, upgrade: false })
      proxy.lie(null)

      // A lie on the chain info: the built call is unchanged.
      const callOf = async () => {
        const before = wallet.published.length
        const call = useContractCall({ domainId: ref(DOMAIN), contractId: ref(counterId), iface: ref(ifaceOf(1)), features: c.features, tag: ref('latest') })
        call.selectMethod('increment')
        await call.send()
        expect(call.error.value).toBeNull()
        incrementHash = call.sentHash.value ?? incrementHash
        expect(wallet.published.length).toBe(before + 1)
        return wallet.published[wallet.published.length - 1]
      }
      const honest = await callOf()
      // The client reads the chain info once per client, so a fresh
      // client reads it under the lie, and another one after it.
      proxy.lie('zeno_chainInfo')
      GatewayService.getInstance().close()
      await c.load()
      expect(proxy.lied().has('zeno_chainInfo')).toBe(true)
      const lied = await callOf()
      proxy.lie(null)
      GatewayService.getInstance().close()
      await c.load()
      expect(lied).toBe(honest)
    })

    step('H2 follows the increment to a finalized receipt, and fails the check under each receipt lie', async () => {
      const follow = (sendHash: string) => {
        const t = useTxTracker()
        t.track(sendHash)
        return t
      }
      const honest = follow(incrementHash)
      await until('a finalized receipt with its check passed', TEN_MINUTES, async () => {
        const state = honest.state.value
        return state?.stage === 'finalized' && state.proof?.state === 'verified' ? state : undefined
      })
      // The increment's receipt check reads zeno_getReceipt and
      // zeno_getReceiptSidecar; a deploy's finalize send also reads
      // zeno_getReceiptProof.
      const lies: [string, string][] = [
        ['zeno_getReceipt', incrementHash],
        ['zeno_getReceiptProof', finalizeHash],
        ['zeno_getReceiptSidecar', incrementHash],
      ]
      for (const [method, sendHash] of lies) {
        proxy.lie(method)
        // A fresh tracker for each lie: the check cache is per tracker.
        const t = follow(sendHash)
        const settled = await until(`the check of ${sendHash} to settle under ${method}`, TEN_MINUTES, async () => {
          const proof = t.state.value?.proof
          return proof && proof.state !== 'waiting' ? proof : undefined
        })
        expect(settled.state, method).toBe('failed')
        proxy.lie(null)
      }
    })

    step('H3 loads the batch with its check passed, and fails it under the batch lie', async () => {
      const receipt = (await (await GatewayService.getInstance().client()).getReceipt(incrementHash as never)).unverified
      const batchId = ref(receipt.batchId)
      const honest = useBatch(ref(DOMAIN), batchId)
      await honest.load()
      expect(honest.l2.value?.check.rootChecked).toBe(true)
      proxy.lie('zeno_getBatch')
      const lied = useBatch(ref(DOMAIN), batchId)
      await lied.load()
      expect(lied.l2.value?.check.rootChecked ?? false).toBe(false)
      expect(lied.failedCheck.value).toBe(true)
      proxy.lie(null)
    })

    step('H4 upgrades the counter, and the Call tab at Finalized refuses until both tags run counter-v2, then encodes with it', async () => {
      expect(await InterfaceResolver.getInstance().forContract(DOMAIN, counterId)).toBe(ifaceOf(1))
      await deploy(counterV2Wasm(), 'OWNER_UPGRADEABLE', counterId)

      // The view at Finalized still runs counter until the upgrade's
      // batch is finalized.
      const fin = useContract(counterId, { domainId: DOMAIN, domainStatus: ref(null) })
      fin.tag.value = 'finalized'
      await until('a verified view at Finalized', TEN_MINUTES, async () => {
        await fin.load()
        return verificationState({ check: fin.viewCheck.value }) === 'verified'
      })
      expect(fin.checkedCodeHash.value, 'Finalized already shows the upgrade').toBe(ifaceOf(1).code_hash)

      const c = useContract(counterId, { domainId: DOMAIN, domainStatus: ref(null) })
      await until('the upgraded view', TEN_MINUTES, async () => {
        await c.load()
        return c.checkedCodeHash.value === ifaceOf(2).code_hash
      })

      // A call encoded with counter at Finalized while latest runs
      // counter-v2 is refused. A read at latest can fail for a moment,
      // as when Settlement's newest batch moves, so any other error is
      // retried.
      const sentBefore = wallet.published.length
      const refused = useContractCall({ domainId: ref(DOMAIN), contractId: ref(counterId), iface: ref(fin.iface.value), features: fin.features, tag: ref('finalized') })
      refused.selectMethod('increment')
      await until('the refusal at Finalized', TWO_MINUTES, async () => {
        await refused.send()
        return refused.error.value === null || refused.error.value.includes(OTHER_CODE)
      })
      expect(refused.error.value).toContain(OTHER_CODE)
      expect(wallet.published.length).toBe(sentBefore)

      // Once Finalized runs counter-v2 too, a call encoded with it is
      // sent.
      await until('counter-v2 at Finalized', TEN_MINUTES, async () => {
        await fin.load()
        return fin.checkedCodeHash.value === ifaceOf(2).code_hash
      })
      const sent = useContractCall({ domainId: ref(DOMAIN), contractId: ref(counterId), iface: ref(fin.iface.value), features: fin.features, tag: ref('finalized') })
      sent.selectMethod('decrement')
      await until('the send at Finalized', TWO_MINUTES, async () => {
        await sent.send()
        return sent.error.value === null || wallet.published.length > sentBefore
      })
      expect(sent.error.value).toBeNull()
      expect(wallet.published.length).toBe(sentBefore + 1)

      expect(await InterfaceResolver.getInstance().forContract(DOMAIN, counterId)).toBe(ifaceOf(2))
    })

    step('H5 transfers ownership to account 9, and the checked view offers the old owner nothing afterwards', async () => {
      const c = useContract(counterId, { domainId: DOMAIN, domainStatus: ref(null) })
      await c.load()
      const manage = manageOf(c, counterId)
      await manage.transferOwnership(accountNine)
      expect(manage.error.value).toBeNull()
      await until('the new owner in a checked view', TEN_MINUTES, async () => {
        await c.load()
        return c.view.value?.result?.owner === accountNine && c.view.value.check.rootChecked
      })
      // The view is the reloaded one: the manage context reads it live.
      expect(c.view.value?.result?.owner).toBe(accountNine)
      expect(manageOf(c, counterId).available.value).toMatchObject({ ownership: false, upgrade: false })
    })

    step('H6 deposits into the vault, withdraws, stops the executors once the batch is accepted, refuses the relay under the proof lie and relays from its own checked proof', async () => {
      const before = await contractIds(accountEight)
      await deploy(vaultWasm(), 'IMMUTABLE')
      vaultId = await newContract(accountEight, before)
      expect(vaultId).not.toBe(counterId)
      const vault = parseInterface(JSON.parse(readFileSync(join(process.cwd(), 'test/fixtures/vault.interface.json'), 'utf8')))
      const features = (await (await GatewayService.getInstance().client()).contracts(DOMAIN)).features
      const view = useContract(vaultId, { domainId: DOMAIN, domainStatus: ref(null) })
      await until('a verified vault view', TEN_MINUTES, async () => {
        await view.load()
        return view.view.value?.check.rootChecked === true
      })
      const manage = manageOf(view, vaultId)
      // The deposit stores one balance leaf, 64 bytes plus its 32-byte
      // value, so the vault needs that much storage first. Each send
      // waits for Settlement to accept it, so the inputs keep order.
      await manage.buyStorage(VAULT_BALANCE_BYTES)
      expect(manage.error.value).toBeNull()
      expect(await receiveOutcome(ledger(), manage.lastHash.value as string, TEN_MINUTES)).toBe('accepted')
      await manage.deposit(ZNN, '1', 100_000_000n)
      expect(manage.error.value).toBeNull()
      expect(await receiveOutcome(ledger(), manage.lastHash.value as string, TEN_MINUTES)).toBe('accepted')

      const call = useContractCall({ domainId: ref(DOMAIN), contractId: ref(vaultId), iface: ref(vault), features: ref(features), tag: ref('latest') })
      call.selectMethod('withdraw')
      call.argTexts.value = [assetIdOf(ZNN), '100000000', accountNine]

      // Older withdrawals to account 9 exist on a kept chain, so the
      // step acts only on the one its own withdraw adds.
      const w = useWithdrawals()
      await w.load(DOMAIN, accountNine)
      expect(w.loadError.value).toBeNull()
      const outboxesBefore = new Set(w.withdrawals.value.map((x) => x.item.outboxId))
      await call.send()
      expect(call.error.value).toBeNull()
      const withdrawHash = call.sentHash.value as string
      const settlementReads = SettlementService.getInstance()
      const rowOf = () => w.withdrawals.value.find((x) => x.item.outboxId === outboxId)

      // The executors relay and release on their own, so they stop
      // once Settlement accepts the withdrawal's batch. They relay only
      // a finalized batch, which comes a withdrawal delay later.
      const gatewayClient = await GatewayService.getInstance().client()
      batchId = (await until('the withdraw\'s receipt', TEN_MINUTES, async () =>
        ({ id: (await gatewayClient.getReceipt(withdrawHash as never)).unverified.batchId }),
        { retryErrors: true }
      )).id
      await until(`Settlement to accept batch ${batchId}`, TEN_MINUTES, async () =>
        (await settlementReads.getBatch(DOMAIN, batchId)) !== null,
        { retryErrors: true }
      )
      restartsBefore = executorHealth(EXECUTORS[0], new Date().toISOString()).restarts
      stoppedAt = new Date().toISOString()
      stopped = stopExecutors()
      process.stdout.write(`stopped ${stopped.join(', ')}\n`)
      expect(stopped, JSON.stringify(executorHealth(EXECUTORS[0], stoppedAt))).toContain(EXECUTORS[0])

      // The gateway serves the proof from its own stores, the
      // executor's files and the node, so the honest proof is served
      // with the executors stopped. The proof-lie step below runs
      // only once it is, so its failed check comes from the lie.
      let listed = false
      try {
        const row = await until('the new withdrawal and its outbox proof', TWO_MINUTES, async () => {
          await w.load(DOMAIN, accountNine)
          if (w.error.value) throw new Error(w.error.value)
          const found = w.withdrawals.value.find((x) => !outboxesBefore.has(x.item.outboxId))
          if (!found) return undefined
          listed = true
          await gatewayClient.getOutboxProof(found.item.outboxId)
          return found
        }, { retryErrors: true })
        outboxId = row.item.outboxId
      } catch (error) {
        const names = stopped
        stopped = []
        startExecutors(names)
        const what = listed ? 'The gateway does not serve the outbox proof' : 'The new withdrawal is not listed'
        throw new Error(`${what} with the executors stopped: ${(error as Error).message}`)
      }
      expect(await settlementReads.isOutboxProcessed(Hash.parse(outboxId)), 'The executor relayed before the stop').toBe(false)

      // A lie on the outbox proof: the client's check refuses it, and
      // the relay sends nothing.
      const beforeProofLie = wallet.published.length
      proxy.lie('zeno_getOutboxProof')
      const refusal = await service.prepareRelay(DOMAIN, outboxId).then(() => null, (error: unknown) => error)
      await w.relay(DOMAIN, outboxId)
      proxy.lie(null)
      expect(isFailedCheck(refusal), String(refusal)).toBe(true)
      expect(w.error.value).toBe((refusal as Error).message)
      expect(wallet.published.length).toBe(beforeProofLie)
      expect(proxy.lied().has('zeno_getOutboxProof')).toBe(true)

      // Settlement relays only from a final batch, so the row reads
      // awaiting finality until the frontier reaches the batch's
      // finalizeAtHeight, and relayable after it.
      const accepted = await settlementReads.getBatch(DOMAIN, batchId)
      if (accepted === null) throw new Error(`Settlement no longer holds batch ${batchId}.`)
      const finalizeAt = accepted.finalizeAtHeight
      await w.load(DOMAIN, accountNine)
      if ((await settlementReads.getFrontierHeight()) < finalizeAt) {
        expect(rowOf()?.state).toBe('awaitingFinality')
      } else {
        process.stdout.write(`batch ${batchId} was final before the first read\n`)
      }
      await until(`the frontier at batch ${batchId}'s finalizeAtHeight ${finalizeAt}`, releaseWait, async () =>
        (await settlementReads.getFrontierHeight()) >= finalizeAt
      )
      await until('the withdrawal relayable', TWO_MINUTES, async () => {
        await w.load(DOMAIN, accountNine)
        return rowOf()?.state === 'relayable'
      })

      // The console's checked relay builds with the executors stopped,
      // and the relay below must send exactly this block.
      const honest = await service.prepareRelay(DOMAIN, outboxId)
      const honestData = Buffer.from(honest.template.data).toString('base64')

      // The console's relay. The relay build reads the proof and
      // Settlement, never the outbox list, so no lie is set.
      await w.relay(DOMAIN, outboxId)
      expect(w.error.value).toBeNull()
      expect(wallet.published[wallet.published.length - 1]).toBe(honestData)
      const relayHash = w.lastHash.value as string
      expect(relayHash).toBeTruthy()
      expect(await receiveOutcome(ledger(), relayHash, TEN_MINUTES)).toBe('accepted')
      expect(await sendSigner(ledger(), relayHash)).toBe(accountEight)
      await until('Settlement to hold the outbox as processed', TWO_MINUTES, async () =>
        settlementReads.isOutboxProcessed(Hash.parse(outboxId))
      )

      // A lie on the outbox list: the row shows the lied amount.
      await w.load(DOMAIN, accountNine)
      const honestRow = w.withdrawals.value.find((x) => x.item.outboxId === outboxId)
      expect(honestRow).toBeDefined()
      expect(honestRow?.item.amount).not.toBe('1')
      proxy.lie('zeno_getOutbox')
      await w.load(DOMAIN, accountNine)
      proxy.lie(null)
      expect(w.error.value).toBeNull()
      expect(w.withdrawals.value.find((x) => x.item.outboxId === outboxId)?.item.amount).toBe('1')

      // A lie on the head: the head shows the lied batch id.
      const heads = useDomainHeads()
      await heads.load(DOMAIN)
      const honestHead = heads.heads.value[DOMAIN]
      expect(honestHead).toBeDefined()
      const side = honestHead.pending ? 'pending' : 'latest'
      const honestTag = honestHead[side]
      if (honestTag === null) throw new Error('The head has neither a pending nor a latest batch.')
      proxy.lie('zeno_getHead')
      await heads.load(DOMAIN)
      proxy.lie(null)
      expect(heads.errors.value[DOMAIN]).toBeUndefined()
      const liedTag = heads.heads.value[DOMAIN][side]
      expect(liedTag).not.toBeNull()
      expect((liedTag?.batchId ?? 0n) >= honestTag.batchId + 100n).toBe(true)

      // The Withdrawals rows and the heads panel bind their badges to
      // no check, so a lie changes only what they show. The page tests
      // "shows a gateway badge on every row, whatever the gateway says
      // is verified" (Withdrawals.test.ts) and "shows the gateway badge
      // for each head, whatever its verified flag says"
      // (DomainOverview.test.ts) pin the badges.
    })

    step('H7 releases the withdrawal after the domain\'s delay and restarts the executors, which run on', async () => {
      const w = useWithdrawals()
      const settlementReads = SettlementService.getInstance()
      const rowOf = () => w.withdrawals.value.find((x) => x.item.outboxId === outboxId)
      await until('the row queued', TEN_MINUTES, async () => {
        await w.load(DOMAIN, accountNine)
        return rowOf()?.state === 'queued'
      })
      // Settlement releases a queued withdrawal only once the domain's
      // withdrawal delay has passed.
      const queuedAt = await settlementReads.getFrontierHeight()
      await until(`${withdrawalDelay} momentums after the row queued`, releaseWait, async () =>
        (await settlementReads.getFrontierHeight()) >= queuedAt + withdrawalDelay
      )
      await w.release(DOMAIN)
      expect(w.error.value).toBeNull()
      const releaseHash = w.lastHash.value as string
      expect(releaseHash).toBeTruthy()
      expect(await receiveOutcome(ledger(), releaseHash, TEN_MINUTES)).toBe('accepted')
      expect(await sendSigner(ledger(), releaseHash)).toBe(accountEight)
      await until('the row released', TEN_MINUTES, async () => {
        await w.load(DOMAIN, accountNine)
        return rowOf()?.state === 'released'
      })

      // The restarted executor reads Settlement's processed flags and
      // sends no relay for the processed message. A consistency fault
      // fails the step at once.
      const restarted = stopped
      const restartedAt = new Date().toISOString()
      startExecutors(restarted)
      stopped = []
      const done = `domain 1 batch ${batchId}: every withdrawal is registered or not relayable`
      const health = await until(`the restarted executor to log "${done}"`, TEN_MINUTES, async () => {
        const now = executorHealth(EXECUTORS[0], restartedAt)
        if (now.log.includes('consistency fault')) throw new Error(`The restarted executor logged a consistency fault:\n${now.log}`)
        return now.log.includes(done) ? now : undefined
      })
      expect(health.running).toBe(true)
      expect(health.restarts).toBe(restartsBefore)
      for (const line of health.log.split('\n').filter((l) => /refus/i.test(l))) {
        process.stdout.write(`executor after the restart: ${line}\n`)
      }
      process.stdout.write(
        `relay registered by this suite; release by this suite; executors stopped ${restarted.join(', ')} from ${stoppedAt} to ${restartedAt}\n`
      )
    })

    step('H8 lied on, or states a reason for, every method the steps read', () => {
      const lied = proxy.lied()
      process.stdout.write(`lied on: ${[...lied].sort().join(', ')}\n`)
      const unexplained = [...proxy.methods()].filter((method) => !lied.has(method) && !(method in NOT_LIED))
      expect(unexplained, `read with no lie and no reason: ${unexplained.join(', ')}`).toEqual([])
    })
  }
)
