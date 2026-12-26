import { lstat, mkdir, writeFile, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { type App, configLoad, configWrite } from '@jib/config'
import { type ComposeInspection, dockerOverridePath } from '@jib/docker'
import { CancelledError, ValidationError, type JibError, errorsToJibError } from '@jib/errors'
import { pathsManagedComposePath, pathsRepoPath } from '@jib/paths'
import { secretsRemoveApp, secretsCreateApp } from '@jib/secrets'
import { sourcesCloneForInspection, sourcesRemoveCheckout } from '@jib/sources'
import { type Step, txRunSteps } from '@jib/tx'
import { addRenderDockerHubCompose } from './dockerhub.ts'
import { addInspectCompose } from './inspect.ts'
import { addConfirmPlan } from './plan.ts'
import { addBuildResolvedApp, addCollectGuidedInputs } from './resolve.ts'
import type { AddFlowObserver, AddFlowParams, AddFlowResult, GuidedInputs } from './types.ts'

interface AddRunContext {
  readonly params: AddFlowParams
  readonly observer: AddFlowObserver
  inspection: ComposeInspection
  workdir: string
  inspectedSha: string
  createdCheckout: boolean
  generatedCompose: boolean
  guided: GuidedInputs
  finalApp: App
  secretsWritten: number
}

/** Registers an app transactionally, rolling back completed steps on failure or cancellation. */
export async function addRun(
  ctx: AddFlowParams,
  observer: AddFlowObserver = {},
): Promise<AddFlowResult | JibError> {
  const state: AddRunContext = {
    params: ctx,
    observer,
    inspection: { composeFiles: [], services: [] },
    workdir: '',
    inspectedSha: '',
    createdCheckout: false,
    generatedCompose: false,
    guided: { domains: [], configEntries: [] },
    finalApp: ctx.draftApp,
    secretsWritten: 0,
  }

  observer.onStateChange?.('inputs_ready')

  const error = await txRunSteps(
    state,
    [
      prepareRepoStep,
      inspectComposeStep,
      collectGuidedInputsStep,
      resolveAppStep,
      confirmPlanStep,
      writeSecretsStep,
      // The watcher can see this app as soon as its config is published.
      writeConfigStep,
    ],
    {
      signal: ctx.signal ?? { cancelled: false },
      cancelled: () => new CancelledError('add cancelled'),
    },
  )
  if (error) {
    return error
  }
  return {
    finalApp: state.finalApp,
    secretsWritten: state.secretsWritten,
    inspectedSha: state.inspectedSha,
    createdCheckout: state.createdCheckout,
  }
}

const prepareRepoStep: Step<AddRunContext, string, JibError> = {
  name: 'repo',
  async up(ctx) {
    const { appName, paths, draftApp, cfg } = ctx.params
    const repoPath = pathsRepoPath(paths, appName, draftApp.repo)
    if (
      Object.entries(cfg.apps).some(
        ([name, app]) => pathsRepoPath(paths, name, app.repo) === repoPath,
      )
    ) {
      return new ValidationError('Another app already manages this checkout.')
    }
    for (const path of [
      join(paths.secretsDir, appName),
      pathsManagedComposePath(paths, appName),
      dockerOverridePath(paths.overridesDir, appName),
      join(paths.stateDir, appName + '.json'),
      join(paths.nginxDir, appName),
      join(repoPath, '.env'),
    ]) {
      try {
        await lstat(path)
        return new ValidationError(
          `Refusing to replace existing app data at ${path}. Move it aside before adding this app.`,
        )
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          return errorsToJibError(error)
        }
      }
    }
    const inspectionCheckout = await sourcesCloneForInspection(ctx.params.cfg, ctx.params.paths, {
      app: ctx.params.appName,
      repo: ctx.params.inputs.repo,
      branch: ctx.params.draftApp.branch,
      ...(ctx.params.args.source ? { source: ctx.params.args.source } : {}),
    })
    if (inspectionCheckout instanceof Error) {
      return inspectionCheckout
    }
    ctx.workdir = inspectionCheckout.workdir
    ctx.createdCheckout = inspectionCheckout.created
    ctx.inspectedSha = inspectionCheckout.sha
    ctx.observer.onStateChange?.('repo_prepared')
    return draftApp.repo
  },
  async down(ctx, repo) {
    const { paths, appName } = ctx.params
    if (ctx.generatedCompose) {
      await rm(pathsManagedComposePath(paths, appName), { force: true })
    }
    if (!ctx.createdCheckout) {
      return undefined
    }
    try {
      return await sourcesRemoveCheckout(ctx.params.paths, ctx.params.appName, repo)
    } catch (error) {
      return errorsToJibError(error)
    }
  },
}

const inspectComposeStep: Step<AddRunContext, undefined, JibError> = {
  name: 'compose inspection',
  async up(ctx) {
    const { paths, appName, draftApp, inputs } = ctx.params
    const target = pathsManagedComposePath(paths, appName)
    let app = draftApp
    if (draftApp.image && !draftApp.compose?.length) {
      try {
        await mkdir(dirname(target), { recursive: true, mode: 0o750 })
        await writeFile(target, addRenderDockerHubCompose(draftApp.image, inputs.persistPaths), {
          flag: 'wx',
          mode: 0o640,
        })
        ctx.generatedCompose = true
        app = { ...draftApp, compose: [target] }
      } catch (error) {
        return errorsToJibError(error)
      }
    }
    const inspection = await addInspectCompose(app, ctx.workdir, target)
    if (inspection instanceof Error) {
      return inspection
    }
    ctx.generatedCompose ||= inspection.composeFiles.includes(target)
    ctx.inspection = inspection
    ctx.observer.onStateChange?.('compose_inspected')
    return undefined
  },
}

const collectGuidedInputsStep: Step<AddRunContext, undefined, JibError> = {
  name: 'guided inputs',
  async up(ctx) {
    const guided = await addCollectGuidedInputs(ctx.params.inputs, ctx.inspection.services)
    if (guided instanceof Error) {
      return guided
    }
    ctx.guided = guided
    ctx.observer.onStateChange?.('guided_inputs_collected')
    return undefined
  },
}

const resolveAppStep: Step<AddRunContext, undefined, JibError> = {
  name: 'resolved app',
  async up(ctx) {
    const finalApp = await addBuildResolvedApp(
      { cfg: ctx.params.cfg, paths: ctx.params.paths },
      {
        appName: ctx.params.appName,
        workdir: ctx.workdir,
        args: ctx.params.args,
        inputs: ctx.params.inputs,
        inspection: ctx.inspection,
        guided: ctx.guided,
      },
    )
    if (finalApp instanceof Error) {
      return finalApp
    }
    ctx.finalApp = finalApp
    ctx.observer.onStateChange?.('app_resolved')
    return undefined
  },
}

const confirmPlanStep: Step<AddRunContext, undefined, JibError> = {
  name: 'plan confirmation',
  async up(ctx) {
    const result = await addConfirmPlan(
      ctx.params.appName,
      ctx.inspection,
      ctx.finalApp,
      ctx.guided.configEntries,
    )
    if (result instanceof Error) {
      return result
    }
    ctx.observer.onStateChange?.('confirmed')
    return undefined
  },
}

/** Writes the final app config and rolls it back if a later step fails. */
const writeConfigStep: Step<AddRunContext, undefined, JibError> = {
  name: 'config',
  async up(ctx) {
    const current = await configLoad(ctx.params.configFile)
    if (current instanceof Error) {
      return current
    }
    if (!isDeepStrictEqual(current, ctx.params.cfg)) {
      return new ValidationError(
        'Configuration changed during inspection. Retry add with the current config.',
      )
    }
    const finalCfg = {
      ...ctx.params.cfg,
      apps: { ...ctx.params.cfg.apps, [ctx.params.appName]: ctx.finalApp },
    }
    const error = await configWrite(ctx.params.configFile, finalCfg)
    if (error instanceof Error) {
      return error
    }
    ctx.observer.onStateChange?.('config_written')
    return undefined
  },
  async down(ctx) {
    const current = await configLoad(ctx.params.configFile)
    if (current instanceof Error) {
      return current
    }
    if (!isDeepStrictEqual(current.apps[ctx.params.appName], ctx.finalApp)) {
      return new ValidationError(
        'App configuration changed during add rollback. Check the app before retrying.',
      )
    }
    const rollbackApps = { ...current.apps }
    delete rollbackApps[ctx.params.appName]
    return await configWrite(ctx.params.configFile, {
      ...current,
      apps: rollbackApps,
    })
  },
}

const writeSecretsStep: Step<AddRunContext, undefined, JibError> = {
  name: 'secrets',
  async up(ctx) {
    const error = await secretsCreateApp(
      ctx.params.paths.secretsDir,
      ctx.params.appName,
      ctx.guided.configEntries,
    )
    if (error) {
      return error
    }
    ctx.secretsWritten = ctx.guided.configEntries.length
    ctx.observer.onStateChange?.('secrets_written')
    return undefined
  },
  async down(ctx) {
    if (!ctx.secretsWritten) {
      return undefined
    }
    return secretsRemoveApp(ctx.params.paths.secretsDir, ctx.params.appName)
  },
}
