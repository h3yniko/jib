import { isDeepStrictEqual } from 'node:util'
import { type Config, configLoad } from '@jib/config'
import { deployApp, deployCreateDeps } from '@jib/deploy'
import { InternalError, type JibError, NotFoundError, errorsToJibError } from '@jib/errors'
import { type Paths, pathsRepoPath } from '@jib/paths'
import { sourcesSync } from '@jib/sources'
import { stateAcquireLock, stateLoad, stateSave } from '@jib/state'
import { tuiSpinner } from '@jib/tui'
import { notificationsNotifyDeployment } from '@/flows/notifications/deliver.ts'
import { sourcesGitCurrentSha } from '@/modules/sources/git.ts'

export interface DeployRunResult {
  app: string
  durationMs: number
  preparedSha: string
  sha: string
  workdir: string
}

const defaults = {
  acquireLock: stateAcquireLock,
  load: stateLoad,
  save: stateSave,
  sync: sourcesSync,
  readHead: sourcesGitCurrentSha,
  deploy: deployApp,
  notify: notificationsNotifyDeployment,
}
type Context = { cfg: Config; paths: Paths }
type Manual = { app: string; trigger: 'manual'; rebuild?: boolean }
type Automatic = { app: string; trigger: 'auto'; ref: string }

/** Rebuild the existing checkout without fetching or switching refs. */
export async function deployRebuildApp(ctx: Context, app: string) {
  const result = await deployRun(ctx, { app, trigger: 'manual', rebuild: true })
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
  const rebuild = input.trigger === 'manual' && input.rebuild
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
    const deps = deployCreateDeps(current, ctx.paths, rebuild ? 'rebuild' : 'deploy')
    if (input.trigger === 'auto') {
      const claimed = await claimAutomaticAttempt(ctx, input, ops)
      if (claimed instanceof Error) {
        return claimed
      }
      if (!claimed) {
        return
      }
      revision = input.ref
      deps.log.info(`${input.app}: attempting revision ${input.ref.slice(0, 7)}`)
    }
    spinner?.start(`preparing ${input.app}`)
    deps.log.info(`${input.app}: preparing source`)
    const ready = rebuild
      ? await localCheckout(pathsRepoPath(ctx.paths, input.app, app.repo), app.image, ops)
      : await ops.sync(
          current,
          ctx.paths,
          { app: input.app },
          input.trigger === 'auto' ? input.ref : undefined,
        )
    if (ready instanceof Error) {
      result = ready
    } else {
      revision = ready.sha
      deps.log.info(`${input.app}: repo ready @ ${ready.sha.slice(0, 8)}`)
      const deployed = await ops.deploy(
        deps,
        { app: input.app, trigger: input.trigger, workdir: ready.workdir, sha: ready.sha },
        (step, message) => {
          stage = step
          deps.log.info(`${input.app}: ${step}: ${message}`)
          spinner?.message(`${step}: ${message}`)
        },
      )
      result =
        deployed instanceof Error
          ? deployed
          : {
              app: input.app,
              durationMs: deployed.durationMs,
              preparedSha: ready.sha,
              sha: deployed.deployedSHA,
              workdir: ready.workdir,
            }
    }
  } catch (error) {
    result = errorsToJibError(error)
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
    ...(app.image || rebuild ? {} : { ref: input.trigger === 'auto' ? input.ref : app.branch }),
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

async function localCheckout(workdir: string, image: string | undefined, ops: typeof defaults) {
  const sha = image ?? (await ops.readHead(workdir))
  return sha instanceof Error ? sha : { workdir, sha }
}

/** Claim the resolved SHA under the app lock. A skipped revision consumes no attempt. */
async function claimAutomaticAttempt(ctx: Context, input: Automatic, ops: typeof defaults) {
  const state = await ops.load(ctx.paths.stateDir, input.app)
  if (state instanceof Error) {
    return state
  }
  if (input.ref === state.deployed_sha || input.ref === state.last_auto_attempted_sha) {
    return false
  }
  // Persist before preparation so interrupted and failed attempts stay suppressed.
  state.last_auto_attempted_sha = input.ref
  return (await ops.save(ctx.paths.stateDir, input.app, state)) ?? true
}
