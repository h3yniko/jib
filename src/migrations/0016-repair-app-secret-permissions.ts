import { constants } from 'node:fs'
import { open, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { InternalError } from '@jib/errors'
import type { JibMigration } from './types.ts'

export const m0016_repair_app_secret_permissions: JibMigration = {
  id: '0016_repair_app_secret_permissions',
  description: 'Restore shared group access to app environment files',
  async up(ctx) {
    return repairAppSecretPermissions(ctx.paths.secretsDir)
  },
}

/** Match the shared secrets parent established by migration 0003. */
export async function repairAppSecretPermissions(
  secretsDir: string,
): Promise<InternalError | undefined> {
  try {
    const owner = await stat(secretsDir)
    for (const entry of await readdir(secretsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === '_jib') {
        continue
      }
      const appDir = join(secretsDir, entry.name)
      await repairPermissions(appDir, owner, true)
      const files = await readdir(appDir, { withFileTypes: true })
      if (files.some((file) => file.name === '.env' && file.isFile())) {
        await repairPermissions(join(appDir, '.env'), owner, false)
      }
    }
    return undefined
  } catch (error) {
    return new InternalError(
      `repair app secret permissions: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
}

// Operate on the opened inode so a replacement cannot redirect chmod or chown.
async function repairPermissions(
  path: string,
  owner: { uid: number; gid: number },
  directory: boolean,
) {
  const flags = constants.O_NOFOLLOW | (directory ? constants.O_DIRECTORY : constants.O_NONBLOCK)
  const handle = await open(path, flags)
  try {
    if (!directory) {
      const info = await handle.stat()
      if (!info.isFile() || info.nlink !== 1) {
        return
      }
    }
    await handle.chown(owner.uid, owner.gid)
    await handle.chmod(directory ? 0o2770 : 0o640)
  } finally {
    await handle.close()
  }
}
