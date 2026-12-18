import { type Config, configLoad } from '@jib/config'
import { NotFoundError, ValidationError, errorsToJibError } from '@jib/errors'
import type { Paths } from '@jib/paths'
import { sourcesSync } from '@jib/sources'
import { stateAcquireLock } from '@jib/state'

/** Only updates the checkout. Deployment state belongs to the build that applies it. */
export async function deployPull(
  ctx: { cfg: Config; paths: Paths },
  app: string,
  ref?: string,
  sync = sourcesSync,
) {
  if (!ctx.cfg.apps[app]) {
    return new NotFoundError(`app "${app}" not found in config`)
  }
  const release = await stateAcquireLock(ctx.paths.locksDir, app, { blocking: false })
  if (release instanceof Error) {
    return release
  }
  try {
    const cfg = await configLoad(ctx.paths.configFile)
    if (cfg instanceof Error) {
      return cfg
    }
    if (cfg.apps[app]?.image) {
      return new ValidationError(
        `App "${app}" uses a Docker image and has no Git checkout to pull.`,
      )
    }
    return await sync(cfg, ctx.paths, { app }, ref)
  } catch (error) {
    return errorsToJibError(error)
  } finally {
    await release()
  }
}
