import { CliError } from '@jib/cli'
import type { Config } from '@jib/config'
import { NotFoundError, type JibError } from '@jib/errors'
import type { Paths } from '@jib/paths'
import { consola } from 'consola'
import type { DeployRunResult } from '@/flows/deploy/run.ts'
import { removeApp } from '@/flows/remove/index.ts'
import type { AddFlowResult } from './types.ts'

export interface InterruptTrap {
  readonly interrupted: boolean
  dispose(): void
}

/** Renders a completed add-and-deploy result for the command output contract. */
export function addRenderResult(app: string, result: AddFlowResult, deploy: DeployRunResult) {
  const { finalApp, secretsWritten } = result
  if (secretsWritten > 0) {
    consola.success(`${secretsWritten} secret(s) set for ${app}`)
  }
  consola.success(`${app} deployed @ ${deploy.sha.slice(0, 8)} (${deploy.durationMs}ms)`)
  const ingress =
    finalApp.domains.length > 0
      ? finalApp.domains
          .map((domain) => `${domain.host} -> ${domain.service ?? 'app'}:${domain.port ?? 'auto'}`)
          .join('\n    ')
      : 'none'
  consola.box(
    `app "${app}" deployed\n  ingress:\n    ${ingress}\n  sha:    ${deploy.sha.slice(0, 8)}`,
  )
}

/** Adds rollback guidance to an add/deploy failure at the command boundary. */
export function addNormalizeDeployError(error: unknown, app: string, configFile: string): CliError {
  const rollbackHint = `rolled back ${app} from ${configFile}; safe to retry: jib add ...`
  const message =
    error instanceof CliError && error.code === 'cancelled'
      ? 'add cancelled'
      : error instanceof Error
        ? error.message
        : String(error)
  const hint =
    error instanceof CliError && error.hint ? `${error.hint}\n${rollbackHint}` : rollbackHint
  return new CliError(
    error instanceof CliError && error.code === 'cancelled' ? 'cancelled' : 'add_failed',
    message,
    { hint },
  )
}

/** Removes an app created by a failed add attempt, treating a missing app as already rolled back. */
export async function addRollbackApp(
  { paths, cfg: originalCfg }: { paths: Paths; cfg: Config },
  app: string,
  added: AddFlowResult,
  attemptedUp: boolean,
): Promise<JibError | undefined> {
  const cfg = { ...originalCfg, apps: { ...originalCfg.apps, [app]: added.finalApp } }
  const result = await removeApp(
    { paths, cfg, rollback: { createdCheckout: added.createdCheckout, attemptedUp } },
    app,
  )
  return result instanceof NotFoundError ? undefined : result
}

/** Installs SIGINT and SIGTERM handlers that allow the flow to observe cancellation safely. */
export function addTrapInterrupt(): InterruptTrap {
  let interrupted = false
  const markInterrupted = () => {
    interrupted = true
  }
  process.once('SIGINT', markInterrupted)
  process.once('SIGTERM', markInterrupted)
  return {
    dispose() {
      process.off('SIGINT', markInterrupted)
      process.off('SIGTERM', markInterrupted)
    },
    get interrupted() {
      return interrupted
    },
  }
}
