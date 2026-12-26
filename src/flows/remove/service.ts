import { rm } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { type Config, configLoad, configWrite } from '@jib/config'
import { dockerComposeFor, dockerOverridePath } from '@jib/docker'
import { InternalError, type JibError, NotFoundError, errorsToJibError } from '@jib/errors'
import { ingressCreateOperator, ingressRelease } from '@jib/ingress'
import { loggingCreateLogger } from '@jib/logging'
import { type Paths, pathsManagedComposePath, pathsRepoPath } from '@jib/paths'
import { secretsRemoveApp, secretsUnlinkEnv } from '@jib/secrets'
import { sourcesRemoveCheckout } from '@jib/sources'
import { stateAcquireLock, stateRemove } from '@jib/state'
import { tuiSpinner } from '@jib/tui'

/** Owns app teardown and its diagnostics, including when called by add rollback. */
export async function removeApp(
  ctx: { paths: Paths; cfg: Config; rollback?: { createdCheckout: boolean; attemptedUp: boolean } },
  app: string,
  ops = { ingressCreateOperator, dockerComposeFor },
): Promise<JibError | undefined> {
  const { paths } = ctx
  const log = loggingCreateLogger('remove')
  const appCfg = ctx.cfg.apps[app]
  if (!appCfg) {
    return new NotFoundError(`app "${app}" not found in config`)
  }
  async function cleanup(label: string, step: () => Promise<JibError | void>) {
    try {
      const error = await step()
      if (error instanceof Error) {
        log.warn(`${app}: ${label}: ${error.message}`)
      }
    } catch (error) {
      log.warn(`${app}: ${label}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const release = await stateAcquireLock(paths.locksDir, app, { blocking: false })
  if (release instanceof Error) {
    return release
  }
  try {
    const cfg = await configLoad(paths.configFile)
    if (cfg instanceof Error) {
      return cfg
    }
    if (!cfg.apps[app]) {
      return new NotFoundError(`app "${app}" not found in config`)
    }
    if (!isDeepStrictEqual(cfg.apps[app], appCfg)) {
      return new InternalError(
        `Configuration changed for ${app}. Review it before retrying removal.`,
      )
    }
    // Add cannot have created a route or container until it attempted Compose up.
    if (!ctx.rollback || ctx.rollback.attemptedUp) {
      // Old routes may still exist after domains were cleared in config.
      const progress = tuiSpinner()
      progress.start(`releasing ingress for ${app}`)
      const error = await ingressRelease(
        paths,
        app,
        (update) => progress.message(update.message),
        ops.ingressCreateOperator,
      )
      progress.stop(error ? 'ingress release failed' : 'ingress released')
      if (error) {
        return new InternalError(
          `Could not release ingress for ${app}: ${error.message}. App kept. Fix the issue and retry jib remove ${app}.`,
          { cause: error },
        )
      }
      const compose = ops.dockerComposeFor(cfg, paths, app)
      if (compose instanceof Error) {
        return compose
      }
      const downError = await compose.down({ quiet: true })
      if (downError) {
        return new InternalError(
          `Compose down failed for ${app} after ingress removal: ${downError.message}. App kept. Fix the issue and retry jib remove ${app}.`,
          { cause: downError },
        )
      }
    }
    const nextApps = { ...cfg.apps }
    delete nextApps[app]
    const saved = await configWrite(paths.configFile, { ...cfg, apps: nextApps })
    if (saved) {
      return saved
    }

    if (ctx.rollback && !ctx.rollback.createdCheckout) {
      await cleanup('env link cleanup', () =>
        secretsUnlinkEnv(paths, app, pathsRepoPath(paths, app, appCfg.repo)),
      )
    } else {
      await cleanup('repo cleanup', () => sourcesRemoveCheckout(paths, app, appCfg.repo))
    }
    await cleanup('secrets cleanup', () => secretsRemoveApp(paths.secretsDir, app))
    await cleanup('state cleanup', () => stateRemove(paths.stateDir, app))
    await cleanup('override cleanup', () =>
      rm(dockerOverridePath(paths.overridesDir, app), { force: true }),
    )
    await cleanup('managed compose cleanup', () =>
      rm(pathsManagedComposePath(paths, app), { force: true }),
    )
  } catch (error) {
    return errorsToJibError(error)
  } finally {
    await release()
  }
}
