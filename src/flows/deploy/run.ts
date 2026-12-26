import { statfs, mkdir } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { type Config, configLoad } from '@jib/config'
import { InternalError, type JibError, NotFoundError, errorsToJibError } from '@jib/errors'
import { loggingCreateLogger } from '@jib/logging'
import { type Paths, pathsRepoPath } from '@jib/paths'
import { sourcesSync } from '@jib/sources'
import { stateAcquireLock, stateLoad, stateSave } from '@jib/state'
import { tuiSpinner } from '@jib/tui'
import { notificationsNotifyDeployment } from '@/flows/notifications/deliver.ts'
import { reconcileApp } from '@/flows/reconcile/app.ts'
import { sourcesGitCurrentSha } from '@/modules/sources/git.ts'

export interface DeployRunResult {
  app: string
  durationMs: number
  sha: string
  workdir: string
}

const defaults = {
  acquireLock: stateAcquireLock,
  load: stateLoad,
  save: stateSave,
  sync: sourcesSync,
  readHead: sourcesGitCurrentSha,
  reconcile: reconcileApp,
  notify: notificationsNotifyDeployment,
}
type Context = { cfg: Config; paths: Paths }
type Manual = { app: string; trigger: 'manual'; inspectedSha?: string; beforeUp?: () => void }
type Automatic = { app: string; trigger: 'auto'; ref: string; signal?: AbortSignal | undefined }

/** Rebuild the existing checkout without fetching or switching refs. */
export async function deployRebuildApp(ctx: Context, app: string) {
  const result = await deployRun(ctx, { app, trigger: 'manual' })
  return result instanceof Error ? result : undefined
}

/** Automatic polls may skip a revision already deployed or attempted. */
export function deployRun(
  ctx: Context,
  input: Manual,
  ops?: typeof defaults,
): Promise<JibError | DeployRunResult>
export function deployRun(
  ctx: Context,
  input: Automatic,
  ops?: typeof defaults,
): Promise<JibError | DeployRunResult | undefined>
export async function deployRun(
  ctx: Context,
  input: Manual | Automatic,
  ops = defaults,
): Promise<JibError | DeployRunResult | undefined> {
  const app = ctx.cfg.apps[input.app]
  if (!app) {
    return new NotFoundError(`app "${input.app}" not found in config`)
  }
  const rebuild = input.trigger === 'manual' && !input.inspectedSha
  const log = loggingCreateLogger(rebuild ? 'rebuild' : 'deploy')
  const spinner = input.trigger === 'manual' && !rebuild ? tuiSpinner() : undefined
  const start = Date.now()
  let stage = 'prepare'
  let revision = app.image ?? ''
  let result: JibError | DeployRunResult
  const release = await ops.acquireLock(ctx.paths.locksDir, input.app, { blocking: false })
  if (release instanceof Error) {
    return release
  }
  try {
    const current = await currentConfig(ctx, input)
    if (!current || current instanceof Error) {
      return current
    }
    if (input.trigger === 'auto') {
      if (input.signal?.aborted) {
        return
      }
      const claimed = await claimAutomaticAttempt(ctx, input, ops)
      if (claimed instanceof Error) {
        return claimed
      }
      if (!claimed) {
        return
      }
      revision = input.ref
      log.info(`${input.app}: attempting revision ${input.ref.slice(0, 7)}`)
    }
    const emit = (step: string, message: string) => {
      stage = step
      log.info(`${input.app}: ${step}: ${message}`)
      spinner?.message(`${step}: ${message}`)
    }
    spinner?.start(`preparing ${input.app}`)
    result = await attemptDeployment({ cfg: current, paths: ctx.paths }, input, ops, {
      start,
      emit,
      prepared(sha: string) {
        revision = sha
      },
    })
    if (!(result instanceof Error)) {
      emit('state', 'recording deployment')
    }
    const saveError = await recordOutcome(ctx.paths.stateDir, input.app, result, ops)
    if (saveError) {
      result =
        result instanceof Error
          ? new InternalError(
              `${result.message}. Recording failure also failed: ${saveError.message}`,
              { cause: { result, saveError } },
            )
          : saveError
    }
  } finally {
    await release()
  }
  spinner?.stop(
    result instanceof Error
      ? `${input.app}: ${stage} failed`
      : `${input.app} deployed @ ${result.sha.slice(0, 8)} (${result.durationMs}ms)`,
  )
  await ops.notify(ctx, {
    app: input.app,
    revision,
    ...(app.repo === undefined || rebuild
      ? {}
      : { ref: input.trigger === 'auto' ? input.ref : app.branch }),
    trigger: input.trigger,
    success: !(result instanceof Error),
    stage,
    durationMs: Date.now() - start,
  })
  if (input.trigger === 'auto' && result instanceof Error) {
    return new InternalError(
      `deploy ${input.app}: ${result.message}; automatic retries paused for ${input.ref.slice(0, 7)}; push a new revision or run "jib pull ${input.app} --ref ${input.ref} && jib rebuild ${input.app}" to retry`,
      { cause: result },
    )
  }
  return result
}

/** The app may have been removed or replaced while probing the remote. */
async function currentConfig(ctx: Context, input: Manual | Automatic) {
  const current = await configLoad(ctx.paths.configFile)
  if (
    current instanceof Error ||
    isDeepStrictEqual(current.apps[input.app], ctx.cfg.apps[input.app])
  ) {
    return current
  }
  if (input.trigger === 'manual') {
    return new InternalError(
      `Configuration changed for ${input.app}. Check the app before deploying again.`,
    )
  }
}

/** Resolve exactly one revision for an admitted attempt and apply its configuration. */
async function attemptDeployment(
  ctx: Context,
  input: Manual | Automatic,
  ops: typeof defaults,
  progress: {
    start: number
    emit: (step: string, message: string) => void
    prepared: (sha: string) => void
  },
): Promise<DeployRunResult | JibError> {
  try {
    const app = ctx.cfg.apps[input.app]!
    const workdir = pathsRepoPath(ctx.paths, input.app, app.repo)
    const ready =
      input.trigger === 'manual'
        ? { workdir, sha: app.image ?? (await ops.readHead(workdir)) }
        : await ops.sync(ctx.cfg, ctx.paths, { app: input.app }, input.ref)
    if (ready instanceof Error) {
      return ready
    }
    const { sha } = ready
    if (sha instanceof Error) {
      return sha
    }
    if (input.trigger === 'manual' && input.inspectedSha && sha !== input.inspectedSha) {
      return new InternalError(
        'Checkout changed after inspection. Review the new revision before retrying add.',
      )
    }
    if (input.trigger === 'auto' && sha !== input.ref) {
      return new InternalError('Fetched revision differs from the automatic attempt.')
    }
    progress.prepared(sha)
    progress.emit('disk', 'checking disk space')
    if (app.image) {
      await mkdir(ready.workdir, { recursive: true, mode: 0o750 })
    }
    const disk = await statfs(ready.workdir)
    const free = disk.bavail * disk.bsize
    if (free < 2 * 1024 * 1024 * 1024) {
      return new InternalError(`insufficient disk space: ${free} bytes free`)
    }
    const failure = await ops.reconcile(ctx, {
      app: input.app,
      workdir: ready.workdir,
      rebuild: true,
      emit: progress.emit,
      ...(input.trigger === 'manual' && input.beforeUp ? { beforeUp: input.beforeUp } : {}),
    })
    return (
      failure ?? {
        app: input.app,
        sha,
        workdir: ready.workdir,
        durationMs: Date.now() - progress.start,
      }
    )
  } catch (error) {
    return errorsToJibError(error)
  }
}

/** Claim the resolved SHA under the app lock. A skipped revision consumes no attempt. */
async function claimAutomaticAttempt(ctx: Context, input: Automatic, ops: typeof defaults) {
  const state = await ops.load(ctx.paths.stateDir, input.app)
  if (state instanceof Error) {
    return state
  }
  if (
    input.signal?.aborted ||
    input.ref === state.deployed_sha ||
    input.ref === state.last_auto_attempted_sha
  ) {
    return false
  }
  // Persist before preparation so interrupted and failed attempts stay suppressed.
  state.last_auto_attempted_sha = input.ref
  return (await ops.save(ctx.paths.stateDir, input.app, state)) ?? true
}
/** Reload the per-stage checkpoints under the lock. Only success advances the deployed revision. */
async function recordOutcome(
  stateDir: string,
  app: string,
  result: JibError | DeployRunResult,
  ops: typeof defaults,
) {
  const state = await ops.load(stateDir, app)
  if (state instanceof Error) {
    return state
  }
  state.last_deploy = new Date().toISOString()
  if (result instanceof Error) {
    state.last_deploy_status = 'failure'
    state.last_deploy_error = result.message
  } else {
    state.deployed_sha = result.sha
    state.deployed_workdir = result.workdir
    state.last_deploy_status = 'success'
    state.last_deploy_error = ''
  }
  return ops.save(stateDir, app, state)
}
