import type { ReadAnswer, RootChecked } from 'zeno-client'
import { answerOf } from '@/core/verification'

type DeployerView = { contracts: { contractId: string }[] }

/**
 * The contract ids in a `contractsByDeployer` answer, newest first.
 * The view carries no state proof, so the client puts the gateway's
 * list under `unproven` and leaves `result` null; a proven answer
 * puts it under `result`.
 */
export function deployedContractIds(answer: RootChecked<ReadAnswer<DeployerView>>): string[] {
  const { result, unproven } = answerOf(answer)
  const view = (result ?? unproven) as DeployerView | null
  if (view === null) throw new Error('The contractsByDeployer answer holds no contract list.')
  return view.contracts.map((c) => c.contractId)
}
