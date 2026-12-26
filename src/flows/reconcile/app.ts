import type { Config } from '@jib/config'
import {
  dockerAllHealthy,
  dockerCheckHealth,
  dockerComposeFor,
  dockerSyncOverride,
} from '@jib/docker'
import {
  InternalError,
  type JibError,
  NotFoundError,
  ValidationError,
  errorsToJibError,
} from '@jib/errors'
import { ingressApplyApp } from '@jib/ingress'
import type { Paths } from '@jib/paths'
import { secretsLinkEnv } from '@jib/secrets'
import { stateLoad, stateSave } from '@jib/state'
import { reconcileDesiredState } from './desired.ts'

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
  checkHealth: dockerCheckHealth,
  applyIngress: ingressApplyApp,
}

/** Reconciles one app while its caller holds the app lock. */
export async function reconcileApp(
  ctx: ReconcileContext,
  input: ReconcileInput,
  deps = defaultDeps,
): Promise<JibError | undefined> {
  const appCfg = ctx.cfg.apps[input.app]
  if (!appCfg) {
    return new NotFoundError(`app "${input.app}" not found in config`)
  }
  const emit = input.emit ?? (() => {})
  try {
    const state = await deps.load(ctx.paths.stateDir, input.app)
    if (state instanceof Error) {
      return state
    }
    emit('override', 'preparing current compose configuration')
    const overrideError = await deps.syncOverride(ctx.paths, input.app, appCfg, input.workdir)
    if (overrideError) {
      return overrideError
    }
    const secretsError = await deps.linkSecrets(ctx.paths, input.app, input.workdir)
    if (secretsError) {
      return secretsError
    }
    const compose = deps.composeFor(ctx.cfg, ctx.paths, input.app, { workdir: input.workdir })
    if (compose instanceof Error) {
      return compose
    }
    const model = await compose.resolvedConfig()
    if (model instanceof Error) {
      return model
    }
    const desired = reconcileDesiredState(ctx, input.app, appCfg, model)
    if (desired instanceof Error) {
      return desired
    }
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
    const upError = await compose.up({ services: appCfg.services ?? [], noBuild: true })
    if (upError) {
      return upError
    }
    if (appCfg.health?.length) {
      emit('health', 'running health checks')
      const results = await deps.checkHealth(appCfg.health)
      if (!dockerAllHealthy(results)) {
        return new InternalError(`health check failed: ${JSON.stringify(results)}`)
      }
    }
    state.applied.runtime = desired.runtime
    const runtimeSaveError = await deps.save(ctx.paths.stateDir, input.app, state)
    if (runtimeSaveError) {
      return runtimeSaveError
    }
    emit('ingress', 'reconciling current routes and global ingress settings')
    const ingressError = await deps.applyIngress(ctx, input.app)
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
