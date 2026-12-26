import type { Config } from '@jib/config'
import { dockerPrepareImage, dockerComposeFor, dockerSyncOverride } from '@jib/docker'
import { type JibError, NotFoundError, ValidationError, errorsToJibError } from '@jib/errors'
import { ingressApplyApp } from '@jib/ingress'
import type { Paths } from '@jib/paths'
import { secretsLinkEnv } from '@jib/secrets'
import { type AppState, stateLoad, stateSave } from '@jib/state'
import { reconcileDesiredState } from './desired.ts'
import { reconcileRoutes } from './routes.ts'

interface ReconcileContext {
  cfg: Config
  paths: Paths
}
interface ReconcileInput {
  app: string
  workdir: string
  rebuild: boolean
  beforeUp?: () => void
  emit?: (step: string, message: string) => void
}

const defaultDeps = {
  syncOverride: dockerSyncOverride,
  linkSecrets: secretsLinkEnv,
  composeFor: dockerComposeFor,
  load: stateLoad,
  save: stateSave,
  routes: reconcileRoutes,
  applyIngress: ingressApplyApp,
}

/** Reconciles one app while its caller holds the app lock. */
export async function reconcileApp(
  ctx: ReconcileContext,
  input: ReconcileInput,
  deps = defaultDeps,
): Promise<JibError | undefined> {
  const emit = input.emit ?? (() => {})
  try {
    const state = await deps.load(ctx.paths.stateDir, input.app)
    if (state instanceof Error) {
      return state
    }
    emit('override', 'preparing current compose configuration')
    const prepared = await prepareRuntime(ctx, input, state, deps)
    if (prepared instanceof Error) {
      return prepared
    }
    const { appCfg, model, compose, desired } = prepared
    const buildPending = desired.hasBuild && state.applied.build !== desired.build
    if (input.rebuild) {
      if (desired.hasBuild) {
        emit('build', `building ${input.app}`)
        const error = await compose.build()
        if (error) {
          return error
        }
      }
      state.applied.build = desired.build
      const error = await deps.save(ctx.paths.stateDir, input.app, state)
      if (error) {
        return error
      }
    }
    emit(
      'up',
      state.applied.runtime === desired.runtime
        ? 'recreating containers'
        : 'applying changed container configuration',
    )
    input.beforeUp?.()
    const upError = await compose.up({ wait: true, noBuild: true })
    if (upError) {
      return upError
    }
    state.services = Object.keys(model.services as Record<string, unknown>)
    state.routes = state.pending_routes ?? []
    delete state.pending_routes
    state.applied.runtime = desired.runtime
    const runtimeSaveError = await deps.save(ctx.paths.stateDir, input.app, state)
    if (runtimeSaveError) {
      return runtimeSaveError
    }
    emit('ingress', 'reconciling current routes and global ingress settings')
    const ingressError = await deps.applyIngress(
      { ...ctx, cfg: { ...ctx.cfg, apps: { ...ctx.cfg.apps, [input.app]: appCfg } } },
      input.app,
    )
    if (ingressError) {
      return ingressError
    }
    state.applied.ingress = desired.ingress
    const ingressSaveError = await deps.save(ctx.paths.stateDir, input.app, state)
    if (ingressSaveError) {
      return ingressSaveError
    }
    if (!input.rebuild && buildPending) {
      return new ValidationError(
        `runtime and ingress applied for ${input.app}, but build inputs changed or the previous build is unverified; run "jib rebuild ${input.app}"`,
      )
    }
  } catch (error) {
    return errorsToJibError(error)
  }
}

/** Resolve ingress against the base Compose model, then validate the final model including our override. */
async function prepareRuntime(
  ctx: ReconcileContext,
  input: ReconcileInput,
  state: AppState,
  deps: typeof defaultDeps,
) {
  const configured = ctx.cfg.apps[input.app]
  if (!configured) {
    return new NotFoundError(`app "${input.app}" not found in config`)
  }
  if (configured.image && !configured.compose?.length) {
    const prepared = await dockerPrepareImage(ctx.paths, input.app, configured.image, input.workdir)
    if (prepared) {
      return prepared
    }
  }
  const secretsError = await deps.linkSecrets(ctx.paths, input.app, input.workdir)
  if (secretsError) {
    return secretsError
  }
  const compose = deps.composeFor(ctx.cfg, ctx.paths, input.app, { workdir: input.workdir })
  if (compose instanceof Error) {
    return compose
  }
  const appCfg = await deps.routes(ctx, configured, state, compose)
  if (appCfg instanceof Error) {
    return appCfg
  }
  const overrideError = await deps.syncOverride(ctx.paths, input.app, appCfg)
  if (overrideError) {
    return overrideError
  }
  const model = await compose.resolvedConfig()
  if (model instanceof Error) {
    return model
  }
  const desired = reconcileDesiredState(ctx, input.app, appCfg, model)
  if (desired instanceof Error) {
    return desired
  }

  return { appCfg, model, compose, desired }
}
