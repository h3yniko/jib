import { join } from 'node:path'
import type { Paths } from '@jib/paths'
import { stateAcquireLock } from '@jib/state'

/** Validation and reload observe every app's files. Acquire app locks first. */
export async function ingressWithLock<Result>(paths: Paths, apply: () => Promise<Result>) {
  const release = await stateAcquireLock(join(paths.locksDir, 'ingress'), 'global')
  if (release instanceof Error) {
    return release
  }
  try {
    return await apply()
  } finally {
    await release()
  }
}
