import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { Hash, SETTLEMENT_ADDRESS, Zenon, settlement } from 'znn-typescript-sdk'
import type { ContractFeatures, ContractInterface, TagName } from 'zeno-client'
import {
  ADDRESS,
  CONTRACT_ID,
  connectWallet,
  disconnectWallet,
  iface,
  runtimeConfig,
  selectorHex,
  simulation,
  stubTakenTokens,
  useSimulateGateway,
} from './call-test-helpers'
import { AccountService } from '../account-service'
import { InterfaceResolver } from '../interface-resolver'
import { useContractCall } from './useContractCall'
import { useDomains } from './useDomains'
import { useSettings } from './useSettings'

const features = (over: Partial<ContractFeatures> = {}): ContractFeatures => ({
  upgrade: true, ownershipTransfer: true, storageQuota: true, payableCalls: true, deposits: true, nativeAddresses: false, ...over,
})

const make = (opts: { iface?: ContractInterface | null; features?: ContractFeatures; tag?: TagName; domainId?: number } = {}) =>
  useContractCall({
    domainId: ref(opts.domainId ?? 1),
    contractId: ref(CONTRACT_ID),
    iface: ref('iface' in opts ? (opts.iface ?? null) : iface),
    features: ref(opts.features ?? features()),
    tag: ref(opts.tag ?? 'latest'),
  })

const withReset: ContractInterface = {
  ...iface,
  methods: [...iface.methods, { name: 'reset', selector: selectorHex('reset'), payable: false, readonly: false, inputs: [], outputs: [] }],
}

const ZNN_STANDARD = 'zts1znnxxxxxxxxxxxxx9z4ulx'
const QSR_STANDARD = 'zts1qsrxxxxxxxxxxxxxmrhc2l'

const domainWord = (id: number) => id.toString(16).padStart(64, '0')

describe('useContractCall', () => {
  beforeEach(() => {
    useSimulateGateway()
  })
  afterEach(async () => {
    await disconnectWallet()
    vi.restoreAllMocks()
  })

  describe('encoding', () => {
    it('encodes the selected method and its arguments', () => {
      const c = make()
      c.selectMethod('add')
      c.argTexts.value = ['5']
      expect(c.payload.value.problem).toBeNull()
      expect(Buffer.from(c.payload.value.bytes as Uint8Array).toString('hex')).toBe(selectorHex('add') + '0000000000000005')
      expect(c.payloadSize.value).toBe(12)
    })

    it('holds the payload back until the arguments parse', () => {
      const c = make()
      c.selectMethod('add')
      c.argTexts.value = ['x']
      expect(c.payload.value.bytes).toBeNull()
      expect(c.payload.value.problem).toBe('Fix the arguments first.')
      expect(c.canSimulate.value).toBe(false)
    })

    it('asks for a method before it encodes', () => {
      expect(make().payload.value.problem).toBe('Choose a method.')
    })

    it('takes a raw hex payload when there is no interface', () => {
      const c = make({ iface: null })
      c.rawPayload.value = '0xdeadbeef'
      expect(c.hasInterface.value).toBe(false)
      expect(Buffer.from(c.payload.value.bytes as Uint8Array).toString('hex')).toBe('deadbeef')
      c.rawPayload.value = 'xyz'
      expect(c.payload.value.problem).toBe('Enter the payload as hex.')
    })

    it('refuses a payload above MaxCallPayload', () => {
      const c = make({ iface: null })
      c.rawPayload.value = '00'.repeat(settlement.MaxCallPayload + 1)
      expect(c.payload.value.problem).toMatch(/above MaxCallPayload/)
    })

    describe('a payload from an interface method taking bytes', () => {
      const putMethod = {
        name: 'put', selector: selectorHex('put'), payable: false, readonly: false,
        inputs: [{ name: 'blob', type: 'bytes' }], outputs: [],
      }
      const withPut: ContractInterface = { ...iface, methods: [...iface.methods, putMethod] }
      const callWith = (size: number) => {
        const c = make({ iface: withPut })
        c.selectMethod('put')
        c.argTexts.value = ['00'.repeat(size)]
        return c
      }
      /** The bytes of the call that carries no blob. */
      const overhead = () => (callWith(0).payload.value.bytes as Uint8Array).length

      it('refuses a payload one byte above MaxCallPayload, simulating and sending nothing', async () => {
        const stub = await connectWallet()
        const rig = useSimulateGateway()
        const c = callWith(settlement.MaxCallPayload + 1 - overhead())
        expect(c.payload.value.problem).toMatch(/above MaxCallPayload/)
        await c.simulate()
        await c.send()
        expect(rig.requests.filter((r) => r.method === 'zeno_simulate')).toHaveLength(0)
        expect(stub.calls.some((x) => x.method === 'sendAccountBlock')).toBe(false)
      })

      it('accepts a payload of exactly MaxCallPayload', () => {
        const c = callWith(settlement.MaxCallPayload - overhead())
        expect(c.payload.value.problem).toBeNull()
        expect((c.payload.value.bytes as Uint8Array).length).toBe(settlement.MaxCallPayload)
      })
    })

    describe('in a domain with limits of its own', () => {
      const { domains } = useDomains()
      beforeEach(() => {
        domains.value = [
          { domainId: 2, runtimeConfig: runtimeConfig({ maxCallPayload: 100, maxInputGas: 5000n }) },
          { domainId: 3, runtimeConfig: runtimeConfig({ maxCallPayload: 16_000 }) },
        ] as never
      })
      afterEach(() => {
        domains.value = []
      })
      const problemOf = (domainId: number, bytes: number) => {
        const c = make({ iface: null, domainId })
        c.rawPayload.value = '00'.repeat(bytes)
        return c.payload.value.problem
      }

      it('holds the payload against them, whether they are below or above the defaults', () => {
        expect(problemOf(2, 100)).toBeNull()
        expect(problemOf(2, 101)).toBe('The payload is 101 bytes, above MaxCallPayload 100.')
        expect(problemOf(3, 16_000)).toBeNull()
        expect(problemOf(1, 16_000)).toMatch(/above MaxCallPayload 8192/)
        expect(make({ domainId: 2 }).limits.value.maxCallPayload).toBe(100)
      })

      it('holds the payload of a method against them too', () => {
        const put = {
          name: 'put', selector: selectorHex('put'), payable: false, readonly: false,
          inputs: [{ name: 'blob', type: 'bytes' }], outputs: [],
        }
        const problemOfPut = (domainId: number, blob: number) => {
          const c = make({ iface: { ...iface, methods: [put] }, domainId })
          c.selectMethod('put')
          c.argTexts.value = ['00'.repeat(blob)]
          return c.payload.value.problem
        }
        expect(problemOfPut(3, 9000)).toBeNull()
        expect(problemOfPut(3, 16_000)).toMatch(/above MaxCallPayload 16000\.$/)
        expect(problemOfPut(2, 100)).toMatch(/above MaxCallPayload 100\.$/)
        expect(problemOfPut(1, 9000)).toMatch(/above MaxCallPayload 8192\.$/)
      })

      it('holds the plasma limit and its suggestion against them', async () => {
        const rig = useSimulateGateway()
        rig.answers.latest = simulation({ gasUsed: 4900n })
        const c = make({ domainId: 2 })
        c.plasmaLimit.value = '5001'
        expect(c.plasma.value.problem).toBe('The plasma limit is above MaxInputGas 5000.')
        c.plasmaLimit.value = '5000'
        expect(c.plasma.value.problem).toBeNull()
        c.selectMethod('get')
        await c.simulate()
        expect(c.suggestedPlasma.value).toBe(5000n)
      })
    })

    it('checks the plasma limit', () => {
      const c = make()
      c.plasmaLimit.value = 'abc'
      expect(c.plasma.value.problem).toMatch(/whole number/)
      c.plasmaLimit.value = (settlement.MaxInputGas + 1n).toString()
      expect(c.plasma.value.problem).toMatch(/above MaxInputGas/)
      c.plasmaLimit.value = '5000'
      expect(c.plasma.value.value).toBe(5000n)
    })

    it('prices the L1 send from its calldata', () => {
      const c = make()
      c.selectMethod('add')
      c.argTexts.value = ['5']
      expect(c.l1Plasma.value).toBeGreaterThanOrEqual(52_500)
    })

    it('knows which methods only read', () => {
      const c = make()
      c.selectMethod('get')
      expect(c.isReadMethod.value).toBe(true)
      c.selectMethod('add')
      expect(c.isReadMethod.value).toBe(false)
    })

    it('offers a deposit only when the domain allows payable calls', () => {
      const on = make()
      on.selectMethod('add')
      expect(on.canDeposit.value).toBe(true)
      const off = make({ features: features({ payableCalls: false }) })
      off.selectMethod('add')
      expect(off.canDeposit.value).toBe(false)
    })
  })

  describe('simulate', () => {
    it('simulates from the anonymous sender when no wallet is connected and decodes the return value', async () => {
      const rig = useSimulateGateway()
      const c = make()
      c.selectMethod('get')
      await c.simulate()
      const sent = rig.requests[0]
      expect(sent.method).toBe('zeno_simulate')
      expect(sent.params[0]).toBe(1)
      expect(sent.params[1]).toMatchObject({
        kind: 'CallL2',
        sender: 'z1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsggv2f',
        targetContract: CONTRACT_ID,
        payload: selectorHex('get'),
        plasmaLimit: '10000000',
      })
      expect(c.details.value?.returnValue).toEqual({ total: 9n })
      expect(c.details.value?.method).toBe('get')
      expect(c.simulation.value?.verified).toBe(false)
    })

    it('simulates from the connected address', async () => {
      const rig = useSimulateGateway()
      await connectWallet()
      const c = make()
      c.selectMethod('add')
      c.argTexts.value = ['3']
      await c.simulate()
      expect((rig.requests[0].params[1] as { sender: string }).sender).toBe(ADDRESS)
    })

    it('names a simulated revert and decodes its fields', async () => {
      const rig = useSimulateGateway()
      rig.answers.latest = simulation({ status: 'REVERT', abortCode: 1, returnData: '000000000000002a' })
      const c = make()
      c.selectMethod('add')
      c.argTexts.value = ['3']
      await c.simulate()
      expect(c.details.value?.tone).toBe('destructive')
      expect(c.details.value?.error).toEqual({ code: 1, name: 'Overflow', fields: { limit: 42n } })
    })

    it('falls back to latest when the gateway does not serve pending', async () => {
      const rig = useSimulateGateway()
      rig.answers.latest = simulation({ gasUsed: 77n })
      const c = make({ tag: 'pending' })
      c.selectMethod('get')
      await c.simulate()
      expect(rig.requests.map((r) => r.params[2])).toEqual(['pending', 'latest'])
      expect(c.simulatedAt.value).toBe('latest')
      expect(c.simulation.value?.gasUsed).toBe(77n)
    })

    it('reads at pending when the gateway serves it', async () => {
      const rig = useSimulateGateway()
      rig.answers.pending = simulation({ gasUsed: 12n })
      const c = make({ tag: 'pending' })
      c.selectMethod('get')
      await c.simulate()
      expect(c.simulatedAt.value).toBe('pending')
    })

    it('suggests a plasma limit from the gas used, with a margin, and applies it', async () => {
      const rig = useSimulateGateway()
      rig.answers.latest = simulation({ gasUsed: 4000n })
      const c = make()
      c.selectMethod('get')
      expect(c.suggestedPlasma.value).toBeNull()
      await c.simulate()
      expect(c.suggestedPlasma.value).toBe(5000n)
      c.applySuggestedPlasma()
      expect(c.plasmaLimit.value).toBe('5000')
    })

    describe('a preview and the form', () => {
      /** A previewed call of `add` with 5 and a deposit of 1 ZNN. */
      const previewed = async (over: Parameters<typeof simulation>[0] = {}) => {
        const rig = useSimulateGateway()
        rig.answers.latest = simulation({ gasUsed: 4000n, ...over })
        const domainId = ref(1)
        const contractId = ref(CONTRACT_ID)
        const c = useContractCall({ domainId, contractId, iface: ref(withReset), features: ref(features()), tag: ref<TagName>('latest') })
        c.selectMethod('add')
        c.argTexts.value = ['5']
        c.depositEnabled.value = true
        c.depositAmount.value = '1'
        expect(c.isOutdated.value).toBe(false)
        await c.simulate()
        expect(c.simulation.value).not.toBeNull()
        expect(c.isOutdated.value).toBe(false)
        return { c, domainId, contractId }
      }

      it('match until a value changes, and again once it is back', async () => {
        const { c } = await previewed()
        const values: [() => void, () => void][] = [
          [() => (c.argTexts.value = ['6']), () => (c.argTexts.value = ['5'])],
          [() => (c.argTexts.value = ['']), () => (c.argTexts.value = ['5'])],
          [() => (c.depositAmount.value = '2'), () => (c.depositAmount.value = '1')],
          [() => (c.depositToken.value = QSR_STANDARD), () => (c.depositToken.value = ZNN_STANDARD)],
          [() => (c.depositEnabled.value = false), () => (c.depositEnabled.value = true)],
          [() => (c.plasmaLimit.value = 'x'), () => (c.plasmaLimit.value = '10000000')],
        ]
        for (const [change, undo] of values) {
          change()
          expect(c.isOutdated.value, change.toString()).toBe(true)
          expect(c.suggestedPlasma.value).toBeNull()
          undo()
          expect(c.isOutdated.value, undo.toString()).toBe(false)
          expect(c.suggestedPlasma.value).toBe(5000n)
        }
      })

      it('part when the contract, the domain or the account changes', async () => {
        const { c, domainId, contractId } = await previewed()
        contractId.value = '22'.repeat(32)
        expect(c.isOutdated.value).toBe(true)
        contractId.value = CONTRACT_ID
        domainId.value = 2
        expect(c.isOutdated.value).toBe(true)
        domainId.value = 1
        expect(c.isOutdated.value).toBe(false)
        await connectWallet()
        expect(c.isOutdated.value).toBe(true)
      })

      it('match for a plasma limit the gas used still fits in', async () => {
        const { c } = await previewed()
        c.applySuggestedPlasma()
        expect(c.isOutdated.value).toBe(false)
        c.plasmaLimit.value = '4000'
        expect(c.isOutdated.value).toBe(false)
        c.plasmaLimit.value = '3999'
        expect(c.isOutdated.value).toBe(true)
      })

      it('part for any other plasma limit once the call ran out of gas', async () => {
        const { c } = await previewed({ status: 'OUT_OF_GAS', gasUsed: 10_000_000n })
        c.applySuggestedPlasma()
        expect(c.plasmaLimit.value).toBe('12500000')
        expect(c.isOutdated.value).toBe(true)
      })

      it('part when the form changed while the preview ran', async () => {
        const { c } = await previewed()
        c.argTexts.value = ['7']
        const running = c.simulate()
        c.argTexts.value = ['8']
        await running
        expect(c.isOutdated.value).toBe(true)
        c.argTexts.value = ['7']
        expect(c.isOutdated.value).toBe(false)
      })
    })

    it('reports a gateway failure and clears the last result', async () => {
      const rig = useSimulateGateway()
      const c = make()
      c.selectMethod('get')
      await c.simulate()
      expect(c.simulation.value).not.toBeNull()
      rig.answers.latest = { code: -32006, message: 'simulation is disabled' }
      await c.simulate()
      expect(c.simulation.value).toBeNull()
      expect(c.error.value).toBe('simulation is disabled')
    })

    it('does not simulate an incomplete call', async () => {
      const rig = useSimulateGateway()
      const c = make()
      c.selectMethod('add')
      await c.simulate()
      expect(rig.requests).toHaveLength(0)
      expect(c.error.value).toBe('Fix the arguments first.')
    })
  })

  describe('domain', () => {
    it('simulates in the context domain, not the settings domain', async () => {
      const rig = useSimulateGateway()
      expect(useSettings().settings.value.domainId).toBe(1)
      const c = make({ domainId: 2 })
      c.selectMethod('get')
      await c.simulate()
      expect(rig.requests[0].params[0]).toBe(2)
    })

    it('sends a call to the context domain, not the settings domain', async () => {
      const stub = await connectWallet()
      expect(useSettings().settings.value.domainId).toBe(1)
      const c = make({ domainId: 2 })
      c.selectMethod('add')
      c.argTexts.value = ['5']
      await c.send()
      expect(c.error.value).toBeNull()
      const block = stub.calls.find((x) => x.method === 'sendAccountBlock')?.args[0] as { data: string }
      const data = Buffer.from(block.data, 'base64').toString('hex')
      expect(data.slice(8, 72)).toBe(domainWord(2))
    })

    it('keeps the domain of the click when the route changes during the send', async () => {
      const stub = await connectWallet()
      const domainId = ref(2)
      const c = useContractCall({
        domainId,
        contractId: ref(CONTRACT_ID),
        iface: ref(iface),
        features: ref(features()),
        tag: ref<TagName>('latest'),
      })
      c.selectMethod('add')
      c.argTexts.value = ['5']
      c.depositEnabled.value = true
      c.depositAmount.value = '1'
      const sending = c.send()
      domainId.value = 3
      await sending
      const block = stub.calls.find((x) => x.method === 'sendAccountBlock')?.args[0] as { data: string }
      expect(Buffer.from(block.data, 'base64').toString('hex').slice(8, 72)).toBe(domainWord(2))
    })

    it('keeps the contract of the click when the route changes during the send', async () => {
      const stub = await connectWallet()
      const contractId = ref(CONTRACT_ID)
      const c = useContractCall({
        domainId: ref(2),
        contractId,
        iface: ref(iface),
        features: ref(features()),
        tag: ref<TagName>('latest'),
      })
      c.selectMethod('add')
      c.argTexts.value = ['5']
      c.depositEnabled.value = true
      c.depositAmount.value = '1'
      const sending = c.send()
      contractId.value = '22'.repeat(32)
      await sending
      const block = stub.calls.find((x) => x.method === 'sendAccountBlock')?.args[0] as { data: string }
      const data = Buffer.from(block.data, 'base64').toString('hex')
      expect(data).toContain(CONTRACT_ID)
      expect(data).not.toContain('22'.repeat(32))
    })

    it('keeps the domain and contract of the click when the route changes during a simulation', async () => {
      const rig = useSimulateGateway()
      const domainId = ref(2)
      const contractId = ref(CONTRACT_ID)
      const c = useContractCall({
        domainId,
        contractId,
        iface: ref(iface),
        features: ref(features()),
        tag: ref<TagName>('latest'),
      })
      c.selectMethod('add')
      c.argTexts.value = ['5']
      c.depositEnabled.value = true
      c.depositAmount.value = '1'
      const simulating = c.simulate()
      domainId.value = 3
      contractId.value = '22'.repeat(32)
      await simulating
      const [domain, input] = rig.requests[0].params as [number, { targetContract: string }]
      expect(domain).toBe(2)
      expect(input.targetContract).toBe(CONTRACT_ID)
    })

    it('simulates the payload, plasma limit and deposit of the click when the form changes while a read is pending', async () => {
      const rig = useSimulateGateway()
      let release: (decimals: number) => void = () => undefined
      vi.spyOn(AccountService, 'getInstance').mockReturnValue(
        Object.assign(Object.create(AccountService.prototype), {
          getTokenDecimals: () => new Promise<number>((resolve) => (release = resolve)),
        })
      )
      const c = make({ iface: withReset })
      c.selectMethod('add')
      c.argTexts.value = ['5']
      c.plasmaLimit.value = '5000'
      c.depositEnabled.value = true
      c.depositAmount.value = '5'
      const simulating = c.simulate()
      c.selectMethod('get')
      c.plasmaLimit.value = '7777'
      c.depositAmount.value = '9'
      release(8)
      await simulating
      const input = rig.requests[0].params[1] as { payload: string; plasmaLimit: string; deposit: { amount: string } }
      expect(input.payload).toBe(selectorHex('add') + '0000000000000005')
      expect(input.plasmaLimit).toBe('5000')
      expect(input.deposit.amount).toBe('500000000')
      expect(c.details.value?.method).toBe('add')
    })
  })

  describe('send', () => {
    it('asks the wallet to sign a CallL2 to Settlement and keeps the hash', async () => {
      const stub = await connectWallet()
      const c = make()
      c.selectMethod('add')
      c.argTexts.value = ['5']
      await c.send()
      expect(c.error.value).toBeNull()
      expect(c.sentHash.value).toBe('ab'.repeat(32))
      const block = stub.calls.find((x) => x.method === 'sendAccountBlock')?.args[0] as { toAddress: string; amount: string; data: string }
      expect(block.toAddress).toBe(SETTLEMENT_ADDRESS.toString())
      expect(block.amount).toBe('0')
      expect(Buffer.from(block.data, 'base64').toString('hex')).toContain(selectorHex('add') + '0000000000000005')
    })

    it('attaches the deposit, converted to base units', async () => {
      const stub = await connectWallet()
      const c = make()
      c.selectMethod('add')
      c.argTexts.value = ['5']
      c.depositEnabled.value = true
      c.depositAmount.value = '1.5'
      await c.send()
      expect(c.error.value).toBeNull()
      const block = stub.calls.find((x) => x.method === 'sendAccountBlock')?.args[0] as { amount: string }
      expect(block.amount).toBe('150000000')
    })

    it('pays no deposit from an account the wallet switched to after the click', async () => {
      const stub = await connectWallet()
      const c = make()
      c.selectMethod('add')
      c.argTexts.value = ['5']
      c.depositEnabled.value = true
      c.depositAmount.value = '1.5'
      let frontier: (() => void) | null = null
      vi.spyOn(AccountService.prototype, 'getFrontierBlockHeight').mockImplementationOnce(() => new Promise((resolve) => (frontier = () => resolve(0))))
      const sending = c.send()
      await vi.waitFor(() => expect(frontier).not.toBeNull())
      stub.emit('accountsChanged', ['z1qzal6c5s9rjnnxd2z7dvdhjxpmmj4fmw56a0mz'])
      frontier!()
      await sending
      expect(c.error.value).toBe('The wallet switched to another account, so nothing was sent.')
      expect(stub.calls.some((x) => x.method === 'sendAccountBlock')).toBe(false)
    })

    it.each([
      ['', 'Enter an amount.'],
      ['1.123456789', 'The token has 8 decimals: enter no more than that.'],
    ])('previews and sends nothing while the attached deposit is %j', async (amount, message) => {
      const rig = useSimulateGateway()
      const stub = await connectWallet()
      const c = make()
      c.selectMethod('add')
      c.argTexts.value = ['5']
      c.depositEnabled.value = true
      c.depositAmount.value = amount
      await c.simulate()
      expect(c.error.value).toBe(message)
      await c.send()
      expect(c.error.value).toBe(message)
      expect(rig.requests).toHaveLength(0)
      expect(stub.calls.some((x) => x.method === 'sendAccountBlock')).toBe(false)
    })

    it('neither previews nor sends a deposit of a token Settlement does not take in the domain', async () => {
      const rig = useSimulateGateway()
      const stub = await connectWallet()
      const taken = stubTakenTokens().mockResolvedValue(null)
      const c = make({ domainId: 2 })
      c.selectMethod('add')
      c.argTexts.value = ['1']
      c.depositEnabled.value = true
      c.depositAmount.value = '1'
      for (const act of [c.simulate, c.send]) {
        c.error.value = null
        await act()
        expect(c.error.value).toBe('Settlement does not take ZNN in domain 2 yet: the administrator has to set a limit for it first.')
      }
      expect(taken.mock.calls.map((x) => x[0])).toEqual([2, 2])
      expect(rig.requests).toHaveLength(0)
      expect(stub.calls.some((x) => x.method === 'sendAccountBlock')).toBe(false)
    })

    it('ignores the amount of a deposit that is switched off', async () => {
      const stub = await connectWallet()
      const c = make()
      c.selectMethod('add')
      c.argTexts.value = ['5']
      c.depositAmount.value = '1.5'
      await c.send()
      expect(c.error.value).toBeNull()
      const block = stub.calls.find((x) => x.method === 'sendAccountBlock')?.args[0] as { amount: string }
      expect(block.amount).toBe('0')
    })

    it('signs no value when the method the form shows is not payable', async () => {
      const stub = await connectWallet()
      const c = make({ iface: withReset })
      c.selectMethod('add')
      c.argTexts.value = ['5']
      c.depositEnabled.value = true
      c.depositAmount.value = '5'
      c.selectMethod('reset')
      await c.send()
      expect(c.error.value).toBeNull()
      const block = stub.calls.find((x) => x.method === 'sendAccountBlock')?.args[0] as { amount: string }
      expect(block.amount).toBe('0')
    })

    it('signs no value when the contract no longer takes payable calls', async () => {
      const stub = await connectWallet()
      const featuresRef = ref(features())
      const c = useContractCall({
        domainId: ref(1),
        contractId: ref(CONTRACT_ID),
        iface: ref(iface),
        features: featuresRef,
        tag: ref('latest'),
      })
      c.selectMethod('add')
      c.argTexts.value = ['5']
      c.depositEnabled.value = true
      c.depositAmount.value = '5'
      featuresRef.value = features({ payableCalls: false })
      await c.send()
      const block = stub.calls.find((x) => x.method === 'sendAccountBlock')?.args[0] as { amount: string }
      expect(block.amount).toBe('0')
    })

    it('signs the deposit of a payable method when the deposit is on', async () => {
      const stub = await connectWallet()
      const c = make()
      c.selectMethod('add')
      c.argTexts.value = ['5']
      c.depositEnabled.value = true
      c.depositAmount.value = '5'
      await c.send()
      const block = stub.calls.find((x) => x.method === 'sendAccountBlock')?.args[0] as { amount: string }
      expect(block.amount).toBe('500000000')
    })

    it('signs the method and deposit of the click when the form changes while a read is pending', async () => {
      const stub = await connectWallet()
      let release: (decimals: number) => void = () => undefined
      vi.spyOn(AccountService, 'getInstance').mockReturnValue(
        Object.assign(Object.create(AccountService.prototype), {
          getTokenDecimals: () => new Promise<number>((resolve) => (release = resolve)),
        })
      )
      const c = make({ iface: withReset })
      c.selectMethod('add')
      c.argTexts.value = ['5']
      c.depositEnabled.value = true
      c.depositAmount.value = '5'
      const sending = c.send()
      c.selectMethod('reset')
      release(8)
      await sending
      const block = stub.calls.find((x) => x.method === 'sendAccountBlock')?.args[0] as { amount: string; data: string }
      expect(Buffer.from(block.data, 'base64').toString('hex')).toContain(selectorHex('add'))
      expect(block.amount).toBe('500000000')
    })

    it('signs the deposit amount, token, payload and plasma limit of the click when the form changes while a read is pending', async () => {
      const stub = await connectWallet()
      let release: (decimals: number) => void = () => undefined
      vi.spyOn(AccountService, 'getInstance').mockReturnValue(
        Object.assign(Object.create(AccountService.prototype), {
          getTokenDecimals: () => new Promise<number>((resolve) => (release = resolve)),
        })
      )
      const c = make()
      c.selectMethod('add')
      c.argTexts.value = ['5']
      c.plasmaLimit.value = '5000'
      c.depositEnabled.value = true
      c.depositAmount.value = '5'
      const sending = c.send()
      c.depositAmount.value = '9'
      c.depositToken.value = QSR_STANDARD
      c.argTexts.value = ['6']
      c.plasmaLimit.value = '7777'
      release(8)
      await sending
      const block = stub.calls.find((x) => x.method === 'sendAccountBlock')?.args[0] as {
        amount: string
        data: string
        tokenStandard: string
      }
      const expected = Zenon.getInstance().embedded.settlement.callL2(
        1,
        Hash.parse(CONTRACT_ID),
        5000n,
        Uint8Array.from(Buffer.from(selectorHex('add') + '0000000000000005', 'hex'))
      )
      expect(Buffer.from(block.data, 'base64').toString('hex')).toBe(Buffer.from(expected.data).toString('hex'))
      expect(block.amount).toBe('500000000')
      expect(block.tokenStandard).toBe(ZNN_STANDARD)
    })

    it('sends even when the preview showed a revert', async () => {
      const rig = useSimulateGateway()
      rig.answers.latest = simulation({ status: 'REVERT', abortCode: 1, returnData: '000000000000002a' })
      const stub = await connectWallet()
      const c = make()
      c.selectMethod('add')
      c.argTexts.value = ['5']
      await c.simulate()
      expect(c.details.value?.tone).toBe('destructive')
      await c.send()
      expect(stub.calls.some((x) => x.method === 'sendAccountBlock')).toBe(true)
    })

    it('reports a send another account signed, naming both accounts and the hash, and keeps no sent hash', async () => {
      const stub = await connectWallet()
      stub.results.sendAccountBlock = { hash: 'cd'.repeat(32), address: 'z1qqjnwjjpnue8xmmpanz6csze6tcmtzzdtfsww7' }
      const c = make()
      c.selectMethod('add')
      c.argTexts.value = ['5']
      c.depositEnabled.value = true
      c.depositAmount.value = '5'
      await c.send()
      expect(c.error.value).toContain('z1qqjnwjjpnue8xmmpanz6csze6tcmtzzdtfsww7')
      expect(c.error.value).toContain(ADDRESS)
      expect(c.error.value).toContain('cd'.repeat(32))
      expect(c.sentHash.value).toBeNull()
    })

    it('reports a send the node shows signed by another account, naming it, and keeps no sent hash', async () => {
      await connectWallet()
      const other = 'z1qqjnwjjpnue8xmmpanz6csze6tcmtzzdtfsww7'
      vi.spyOn(AccountService.prototype, 'getBlockByHash').mockResolvedValue({
        hash: 'ab'.repeat(32),
        height: 1,
        address: other,
        toAddress: SETTLEMENT_ADDRESS.toString(),
        tokenStandard: ZNN_STANDARD,
        amount: '0',
        data: '',
      })
      const c = make()
      c.selectMethod('add')
      c.argTexts.value = ['5']
      await c.send()
      expect(c.error.value).toContain(other)
      expect(c.error.value).toContain(ADDRESS)
      expect(c.sentHash.value).toBeNull()
    })

    it('needs a connected wallet', async () => {
      const c = make()
      c.selectMethod('add')
      c.argTexts.value = ['5']
      await c.send()
      expect(c.error.value).toBe('Connect a wallet first.')
      expect(c.sentHash.value).toBeNull()
    })

    it('reports a rejection in the wallet', async () => {
      const stub = await connectWallet()
      stub.failures.sendAccountBlock = { code: 4001, message: 'rejected' }
      const c = make()
      c.selectMethod('add')
      c.argTexts.value = ['5']
      await c.send()
      expect(c.error.value).toBe('The request was rejected in the wallet.')
      expect(c.isSending.value).toBe(false)
    })
  })
  describe('a call encoded at the finalized tag', () => {
    const OTHER_CODE =
      'The contract runs other code at the latest tag than the interface this call was encoded with, so the console does not send it. Switch the tag to Latest, or send once Finalized shows the same code.'
    const NOT_CHECKED =
      'The console could not check the code the contract runs at the latest tag, so it does not send a call encoded at Finalized. Try again, or switch the tag to Latest.'
    const CODE = 'c0de'.repeat(16)
    const sends = (stub: { calls: { method: string }[] }) => stub.calls.filter((x) => x.method === 'sendAccountBlock').length
    const readAtLatest = () => vi.spyOn(InterfaceResolver.prototype, 'readCodeHash')

    const addFive = (c: ReturnType<typeof make>) => {
      c.selectMethod('add')
      c.argTexts.value = ['5']
    }

    it('refuses the call while the latest tag runs other code', async () => {
      const stub = await connectWallet()
      readAtLatest().mockResolvedValue('dd'.repeat(32))
      const c = make({ iface: { ...iface, code_hash: CODE }, tag: 'finalized' })
      addFive(c)
      await c.send()
      expect(c.error.value).toBe(OTHER_CODE)
      expect(sends(stub)).toBe(0)
      expect(c.sentHash.value).toBeNull()
    })

    it('refuses the call when the code at the latest tag cannot be checked', async () => {
      const stub = await connectWallet()
      readAtLatest().mockResolvedValue(null)
      const c = make({ iface: { ...iface, code_hash: CODE }, tag: 'finalized' })
      addFive(c)
      await c.send()
      expect(c.error.value).toBe(NOT_CHECKED)
      expect(sends(stub)).toBe(0)
      expect(c.sentHash.value).toBeNull()
    })

    it('sends when the latest tag runs the same code, whatever the letter case of the hashes', async () => {
      const stub = await connectWallet()
      const read = readAtLatest().mockResolvedValue(CODE)
      const c = make({ iface: { ...iface, code_hash: CODE.toUpperCase() }, tag: 'finalized' })
      addFive(c)
      await c.send()
      expect(read).toHaveBeenCalledWith(1, CONTRACT_ID)
      expect(c.error.value).toBeNull()
      expect(sends(stub)).toBe(1)
      expect(c.sentHash.value).toBe('ab'.repeat(32))
    })

    it.each(['latest', 'pending'] as const)('reads no code hash for a call at %s', async (tag) => {
      const stub = await connectWallet()
      const read = readAtLatest().mockResolvedValue('dd'.repeat(32))
      const c = make({ tag })
      addFive(c)
      await c.send()
      expect(read).not.toHaveBeenCalled()
      expect(c.error.value).toBeNull()
      expect(sends(stub)).toBe(1)
    })

    it('reads no code hash for a raw payload with no interface', async () => {
      const stub = await connectWallet()
      const read = readAtLatest().mockResolvedValue('dd'.repeat(32))
      const c = make({ iface: null, tag: 'finalized' })
      c.rawPayload.value = '0xdeadbeef'
      await c.send()
      expect(read).not.toHaveBeenCalled()
      expect(c.error.value).toBeNull()
      expect(sends(stub)).toBe(1)
    })

    it('shows the error of a code hash read that fails, and sends nothing', async () => {
      const stub = await connectWallet()
      readAtLatest().mockRejectedValue(new Error('gateway down'))
      const c = make({ iface: { ...iface, code_hash: CODE }, tag: 'finalized' })
      addFive(c)
      await c.send()
      expect(c.error.value).toBe('gateway down')
      expect(sends(stub)).toBe(0)
      expect(c.isSending.value).toBe(false)
    })

    it('compares with the interface of the click when the interface changes during the read', async () => {
      const stub = await connectWallet()
      let answer: (hash: string) => void = () => undefined
      readAtLatest().mockReturnValue(new Promise<string>((resolve) => (answer = resolve)))
      const ifaceRef = ref<ContractInterface | null>({ ...iface, code_hash: CODE })
      const c = useContractCall({
        domainId: ref(1),
        contractId: ref(CONTRACT_ID),
        iface: ifaceRef,
        features: ref(features()),
        tag: ref('finalized'),
      })
      addFive(c)
      const sending = c.send()
      ifaceRef.value = { ...iface, code_hash: 'dd'.repeat(32) }
      answer('dd'.repeat(32))
      await sending
      expect(c.error.value).toBe(OTHER_CODE)
      expect(sends(stub)).toBe(0)
    })

    it('refuses a payable call with a deposit before it reads the deposit token', async () => {
      const stub = await connectWallet()
      readAtLatest().mockResolvedValue('dd'.repeat(32))
      const decimals = vi.spyOn(AccountService.prototype, 'getTokenDecimals').mockResolvedValue(8)
      const c = make({ iface: { ...iface, code_hash: CODE }, features: features({ payableCalls: true }), tag: 'finalized' })
      addFive(c)
      expect(c.canDeposit.value).toBe(true)
      c.depositEnabled.value = true
      c.depositAmount.value = '1'
      await c.send()
      expect(c.error.value).toBe(OTHER_CODE)
      expect(decimals).not.toHaveBeenCalled()
      expect(sends(stub)).toBe(0)
    })
  })
})
