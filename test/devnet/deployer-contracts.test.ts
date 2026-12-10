import { describe, expect, it } from 'vitest'
import { GatewayClient } from 'zeno-client'
import { call, recordedSends, replayClient, settlementFromGateway } from '../replay-client'
import { deployedContractIds } from './deployer-contracts'

const DEPLOYER = (call('read contractsByDeployer').params[2] as { address: string }).address

describe('deployedContractIds', () => {
  it('lists the contracts of an answer the gateway sent without proofs', async () => {
    const client = new GatewayClient(replayClient().client, { settlement: settlementFromGateway(), sends: recordedSends })
    const answer = await (await client.contracts(1)).contractsByDeployer(DEPLOYER)
    expect(answer.check).toMatchObject({ proofs: 0, pathsChecked: false })
    expect(deployedContractIds(answer)).toEqual(['e51868b0f2074112d6fc9d17622ca93d9823b4f3c9ad9c201202cf9c529b0e38'])
  })

  it('lists the contracts of a proven answer', () => {
    const answer = { result: { contracts: [{ contractId: 'aa' }, { contractId: 'bb' }] }, unproven: null, check: { rootChecked: true } }
    expect(deployedContractIds(answer as never)).toEqual(['aa', 'bb'])
  })

  it('throws when the answer holds no list at all', () => {
    const answer = { result: null, unproven: null, check: { rootChecked: true } }
    expect(() => deployedContractIds(answer as never)).toThrow('The contractsByDeployer answer holds no contract list.')
  })
})
