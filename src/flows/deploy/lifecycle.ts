import type { Config } from '@jib/config'
import { dockerComposeFor } from '@jib/docker'
import { InternalError, type JibError, NotFoundError, errorsToJibError } from '@jib/errors'
import { type Paths, pathsRepoPath } from '@jib/paths'
import { stateAcquireLock } from '@jib/state'
import { reconcileApp } from '@/flows/reconcile/app.ts'

type AppContext = { cfg: Config; paths: Paths }

/** Starts containers with current env/config without syncing source or rebuilding. */
export function deployStartApp(ctx: AppContext, app: string): Promise<JibError | undefined> {
  return withAppCompose(ctx, app, 'start')
}

/** Recreates containers to apply env/config changes, just like starting them. */
export function deployRestartApp(ctx: AppContext, app: string): Promise<JibError | undefined> {
  return deployStartApp(ctx, app)
}

/** Stops containers while retaining persistent data and app configuration. */
export function deployStopApp(ctx: AppContext, app: string): Promise<JibError | undefined> {
  return withAppCompose(ctx, app, 'stop')
}

/** Owns Compose preparation and keeps the app lock held until the operation completes. */
async function withAppCompose(
  ctx: AppContext,
  app: string,
  operation: 'start' | 'stop',
): Promise<JibError | undefined> {
  const appCfg = ctx.cfg.apps[app]
  if (!appCfg) {
    return new NotFoundError(`app "${app}" not found in config`)
  }
  try {
    const release = await stateAcquireLock(ctx.paths.locksDir, app, { blocking: false })
    if (release instanceof Error) {
      return release
    }
    try {
      const workdir = pathsRepoPath(ctx.paths, app, appCfg.repo)
      if (operation === 'start') {
        return await reconcileApp(ctx, { app, workdir, rebuild: false })
      }
      const compose = dockerComposeFor(ctx.cfg, ctx.paths, app, { workdir })
      if (compose instanceof Error) {
        return compose
      }
      const error = await compose.down()
      if (error) {
        return new InternalError(
          `Could not stop ${app}. Check the Compose files and retry jib stop ${app}. ${error.message}`,
          { cause: error },
        )
      }
    } finally {
      await release()
    }
  } catch (error) {
    return errorsToJibError(error)
  }
}
