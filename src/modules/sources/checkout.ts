import { InternalError, type JibError, errorsToJibError } from '@jib/errors'
import { pathsPathExistsResult } from '@jib/paths'
import * as git from './git.ts'

/** Ensures `workdir` is a usable checkout and returns a typed Git or filesystem error on failure. */
export async function sourcesEnsureCheckout(
  workdir: string,
  url: string,
  branch: string,
  env: git.GitEnv,
): Promise<JibError | undefined> {
  try {
    const initialExists = await pathsPathExistsResult(workdir)
    if (initialExists instanceof Error) {
      return initialExists
    }

    if (!initialExists) {
      return await git.sourcesGitClone(url, workdir, { branch, env })
    }
    const [repoReady, hasRemote] = await Promise.all([
      git.sourcesGitIsRepo(workdir),
      git.sourcesGitHasRemote(workdir),
    ])
    if (!repoReady || !hasRemote) {
      return new InternalError(
        `Cannot verify the Git checkout at ${workdir}. Check ownership, Git access and the origin remote, or move the directory aside before retrying.`,
      )
    }
    return await git.sourcesGitSetRemoteUrl(workdir, url)
  } catch (error) {
    return errorsToJibError(error)
  }
}
