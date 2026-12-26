import { CancelledError, InternalError, type JibError, RollbackError } from '@jib/errors'
import type { DeployRunResult } from '../deploy/run.ts'
import type { AddFlowResult } from './types.ts'

export interface InterruptState {
  readonly interrupted: boolean
}

/** Runs add, deploy, and rollback in order while preserving the original failure after rollback. */
export async function addRunSequence(
  add: () => Promise<AddFlowResult | JibError>,
  deploy: (result: AddFlowResult) => Promise<DeployRunResult | JibError>,
  rollback: (result: AddFlowResult) => Promise<undefined | JibError>,
  interrupt: InterruptState,
): Promise<{ addResult: AddFlowResult; deployResult: DeployRunResult } | JibError> {
  let addResult: AddFlowResult | undefined

  try {
    const added = await add()
    if (added instanceof Error) {
      return added
    }
    addResult = added

    if (interrupt.interrupted) {
      return addRollbackAfterFailure(addResult, new CancelledError('add cancelled'), rollback)
    }

    const deployResult = await deploy(addResult)
    if (deployResult instanceof Error) {
      return addRollbackAfterFailure(addResult, deployResult, rollback)
    }

    return { addResult, deployResult }
  } catch (error) {
    if (!addResult) {
      const message = error instanceof Error ? error.message : String(error)
      return new InternalError(message, { cause: error })
    }
    return addRollbackAfterFailure(addResult, error, rollback)
  }
}

/** Attempts rollback and returns a shared rollback error that retains the original failure. */
async function addRollbackAfterFailure(
  addResult: AddFlowResult,
  failure: unknown,
  rollback: (result: AddFlowResult) => Promise<undefined | JibError>,
): Promise<JibError> {
  const message = failure instanceof Error ? failure.message : String(failure)
  try {
    const rollbackError = await rollback(addResult)
    if (rollbackError instanceof Error) {
      return new InternalError(`${message}. Add rollback failed: ${rollbackError.message}`, {
        cause: { failure, rollbackError },
      })
    }
  } catch (error) {
    return new InternalError(
      `${message}. Add rollback failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: { failure, error } },
    )
  }
  return new RollbackError(message, failure)
}
