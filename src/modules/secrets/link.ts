import { readlink, stat, symlink, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { InternalError, type JibError, errorsToJibError } from '@jib/errors'
import type { Paths } from '@jib/paths'

/** Never remove a regular file or a link to another destination. */
export async function secretsUnlinkEnv(paths: Paths, app: string, workdir: string) {
  const dest = join(workdir, '.env')
  try {
    if ((await readlink(dest)) === join(paths.secretsDir, app, '.env')) {
      await unlink(dest)
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'EINVAL') {
      return errorsToJibError(error)
    }
  }
}

/** Symlinks the managed env file into the prepared workdir when one exists. */
export async function secretsLinkEnv(
  paths: Paths,
  app: string,
  workdir: string,
): Promise<JibError | undefined> {
  const src = join(paths.secretsDir, app, '.env')
  const dest = join(workdir, '.env')
  try {
    await stat(src)
  } catch (error) {
    const code = typeof error === 'object' && error && 'code' in error ? error.code : undefined
    if (code === 'ENOENT') {
      return secretsUnlinkEnv(paths, app, workdir)
    }
    const message = error instanceof Error ? error.message : String(error)
    return new InternalError(message, { cause: error })
  }

  try {
    await symlink(src, dest)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      return errorsToJibError(error)
    }
    if ((await readlink(dest).catch(() => undefined)) !== src) {
      return new InternalError(
        `Refusing to replace an existing .env at ${dest}. Move it aside before applying managed settings.`,
      )
    }
  }
}
