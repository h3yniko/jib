import { CliError } from '@jib/cli'
import { configLoad, configLoadContext } from '@jib/config'
import { CancelledError, RollbackError, ValidationError } from '@jib/errors'
import { sourcesPreflightSelection } from '@jib/sources'
import { deployRun } from '../deploy/run.ts'
import { addBuildDraftApp } from './app.ts'
import { addChooseInitialSource, addCreateInspectionObserver } from './command-support.ts'
import { addNormalizeError } from './errors.ts'
import { addGatherInputs, addResolveAppName } from './inputs.ts'
import { addRun } from './run.ts'
import {
  addNormalizeDeployError,
  addRenderResult,
  addRollbackApp,
  addTrapInterrupt,
} from './runtime.ts'
import { addRunSequence } from './sequence.ts'

export type AddCommandArgs = Parameters<typeof addGatherInputs>[0] & {
  app?: string
  credentials?: string
  branch?: string
}

/** Runs app registration and deployment, returning a typed error on failure. */
export async function addRunCommand(args: AddCommandArgs) {
  const loaded = await prepareCommandInputs(args)
  if (loaded instanceof Error) {
    return loaded
  }
  const { preflight, flowArgs, paths, appName, inputs } = loaded
  const inspection = addCreateInspectionObserver()
  let attemptedUp = false
  const interrupt = addTrapInterrupt()

  try {
    const sequence = await addRunSequence(
      async () => {
        const draftApp = addBuildDraftApp(flowArgs, inputs)
        if (draftApp instanceof Error) {
          return draftApp
        }
        const result = await addRun(
          {
            appName,
            args: flowArgs,
            cfg: preflight.cfg,
            configFile: paths.configFile,
            inputs,
            paths,
            draftApp,
            signal: {
              get cancelled() {
                return interrupt.interrupted
              },
            },
          },
          inspection.observer,
        )
        if (result instanceof Error && !(result instanceof CancelledError)) {
          return addNormalizeError(result, appName, paths.configFile)
        }
        return result
      },
      (result) =>
        deployRun(
          {
            cfg: { ...preflight.cfg, apps: { ...preflight.cfg.apps, [appName]: result.finalApp } },
            paths,
          },
          {
            app: appName,
            trigger: 'manual',
            inspectedSha: result.inspectedSha,
            beforeUp: () => {
              attemptedUp = true
            },
          },
        ),
      (result) => addRollbackApp({ paths, cfg: preflight.cfg }, appName, result, attemptedUp),
      interrupt,
    )
    if (sequence instanceof CancelledError) {
      inspection.fail()
      return new CliError('cancelled', sequence.message)
    }
    if (sequence instanceof RollbackError) {
      const original = interrupt.interrupted
        ? new CliError('cancelled', 'add cancelled')
        : sequence.original
      inspection.fail()
      return addNormalizeDeployError(original, appName, paths.configFile)
    }
    if (sequence instanceof Error) {
      inspection.fail()
      return sequence
    }
    const { addResult, deployResult } = sequence
    inspection.stop()
    addRenderResult(appName, addResult, deployResult)
  } finally {
    interrupt.dispose()
  }
}

/** Resolves the app, source setup, and validated inputs before starting registration. */
async function prepareCommandInputs(args: AddCommandArgs) {
  const loaded = await configLoadContext()
  if (loaded instanceof Error) {
    return loaded
  }
  const { paths } = loaded
  let { cfg } = loaded
  const appName = await addResolveAppName(
    typeof args.app === 'string' ? args.app : undefined,
    cfg.apps,
  )
  if (appName instanceof Error) {
    return appName
  }
  const inputs = await addGatherInputs(args)
  if (inputs instanceof Error) {
    return inputs
  }
  const source = inputs.image
    ? { created: false, value: args.credentials }
    : await addChooseInitialSource(cfg, paths, args.credentials)
  if (source instanceof Error) {
    return source
  }
  if (source.created) {
    const reloaded = await configLoad(paths.configFile)
    if (reloaded instanceof Error) {
      return reloaded
    }
    cfg = reloaded
  }
  if (inputs.image && args.branch !== undefined) {
    return new ValidationError('--branch requires --repo')
  }
  const preflight =
    inputs.image !== undefined
      ? { cfg, source: source.value, branch: 'main' }
      : await sourcesPreflightSelection(
          { cfg, paths },
          {
            app: appName,
            repo: inputs.repo,
            source: source.value,
            branch: typeof args.branch === 'string' ? args.branch : undefined,
          },
        )
  if (preflight instanceof Error) {
    return preflight
  }

  const flowArgs: { source?: string; branch?: string } = {
    branch: preflight.branch,
    ...(preflight.source ? { source: preflight.source } : {}),
  }
  return { preflight, flowArgs, paths, appName, inputs }
}
