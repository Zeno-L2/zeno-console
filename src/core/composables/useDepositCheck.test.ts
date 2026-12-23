import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { TokenStandard, settlement } from 'znn-typescript-sdk'
import { ADDRESS, CONTRACT_ID, connectWallet, disconnectWallet, iface, simulation, useSimulateGateway } from './call-test-helpers'
import { useContractManage } from './useContractManage'
import { useDepositCheck } from './useDepositCheck'

const token = TokenStandard.fromCore(Buffer.from('00112233445566778899', 'hex'))
const request = { domainId: 7, contractId: CONTRACT_ID, sender: ADDRESS, token, amount: 1_500_000n, plasmaLimit: 10_000_000n }

describe('useDepositCheck', () => {
  beforeEach(() => connectWallet())
  afterEach(async () => {
    await disconnectWallet()
    vi.restoreAllMocks()
  })

  it('asks what the deposit would do after the newest batch, and lets one go that succeeds', async () => {
    const rig = useSimulateGateway()
    rig.answers.pending = simulation()
    const check = useDepositCheck(ref(null))
    expect(await check.allows(request)).toBe(true)
    expect(check.expected.value).toBeNull()
    expect(rig.requests).toHaveLength(1)
    const [domainId, input, tag] = rig.requests[0].params as [number, Record<string, unknown>, string]
    expect([domainId, tag]).toEqual([7, 'pending'])
    expect(input).toMatchObject({
      kind: 'Deposit',
      sender: ADDRESS,
      targetContract: CONTRACT_ID,
      deposit: { asset: settlement.assetIdFromZts(token).toString(), amount: '1500000' },
    })
  })

  it('holds a deposit back that would fail, and says why, at latest where no pending batch is served', async () => {
    const rig = useSimulateGateway()
    rig.answers.latest = simulation({ status: 'STORAGE_QUOTA_EXCEEDED' })
    const check = useDepositCheck(ref(null))
    expect(await check.allows(request)).toBe(false)
    expect(check.expected.value).toMatchObject({ status: 'STORAGE_QUOTA_EXCEEDED', explanation: expect.stringContaining('Buy storage') })

    rig.answers.latest = simulation({ status: 'REVERT', abortCode: 1, returnData: '000000000000002a' })
    const named = useDepositCheck(ref(iface))
    expect(await named.allows(request)).toBe(false)
    expect(named.expected.value?.error?.name).toBe('Overflow')

    rig.answers.latest = simulation()
    expect(await named.allows(request)).toBe(true)
    expect(named.expected.value).toBeNull()
  })

  it.each([
    ['fail', 'STORAGE_QUOTA_EXCEEDED'],
    ['succeed', 'SUCCESS'],
  ])('sends nothing when the account or the contract changed before the answer, though it would %s', async (_what, status) => {
    const rig = useSimulateGateway()
    rig.answers.pending = simulation({ status })
    const check = useDepositCheck(ref(null))
    const text = 'The account or the contract changed before the wallet was asked, so nothing was sent.'
    const signal = check.start()
    const answer = check.allows(request)
    check.reset()
    await expect(answer).rejects.toThrow(text)
    expect([signal.aborted, check.expected.value]).toEqual([true, null])
    // Before the gateway is asked at all.
    check.start()
    check.reset()
    await expect(check.allows(request)).rejects.toThrow(text)
    expect([rig.requests.length, check.isAsking.value]).toEqual([1, false])
    // The next one is judged as usual.
    const first = check.start()
    expect(check.start()).not.toBe(first)
    expect(first.aborted).toBe(true)
    expect(await check.allows(request)).toBe(status === 'SUCCESS')
  })

  it('says that it is asking until it has the answer, or none', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const rig = useSimulateGateway()
    const check = useDepositCheck(ref(null))
    for (const answer of [simulation(), { code: -32603, message: 'busy' }]) {
      rig.answers = { pending: answer }
      const done = check.allows(request)
      expect(check.isAsking.value).toBe(true)
      await done
      expect(check.isAsking.value).toBe(false)
    }
  })

  it('ends a deposit held back without a send and without an error, and does not ask about one sent anyway', async () => {
    const beforeDeposit = vi.fn(async () => false)
    const manage = useContractManage({ domainId: ref(7), contractId: ref(CONTRACT_ID), view: ref(null), check: ref(null), features: ref(null), beforeDeposit })
    await manage.deposit(manage.ZNN, '1.5', 10_000_000n)
    expect(beforeDeposit).toHaveBeenCalledWith({
      domainId: 7, contractId: CONTRACT_ID, sender: ADDRESS, token: expect.anything(), amount: 150_000_000n, plasmaLimit: 10_000_000n,
    })
    expect([manage.error.value, manage.lastHash.value, manage.isSending.value]).toEqual([null, null, false])

    await manage.deposit(manage.ZNN, '1.5', 10_000_000n, true)
    expect(beforeDeposit).toHaveBeenCalledTimes(1)
    expect(manage.lastHash.value).not.toBeNull()
  })

  it('holds nothing back when the gateway cannot answer', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const rig = useSimulateGateway()
    rig.answers = { pending: { code: -32603, message: 'busy' } }
    const check = useDepositCheck(ref(null))
    expect(await check.allows(request)).toBe(true)
    expect(check.expected.value).toBeNull()
  })
})
