import { join } from 'node:path'
import { InternalError } from '@jib/errors'
import { pathsPathExistsResult } from '@jib/paths'
import { $ } from '@/libs/shell'

/** Canonical SSH clone URL for `owner/repo`. */
export function githubRemoteSshCloneUrl(repo: string): string {
  return `git@github.com:${repo}.git`
}

/** Credentials must never be part of a clone URL or stored origin. */
export function githubRemoteHttpsCloneUrl(repo: string): string {
  return `https://github.com/${repo}.git`
}

/** On resolution failure, scrub only the old Jib-generated origin for this exact repo. */
export async function githubCleanLegacyOrigin(dir: string, repo: string) {
  const exists = await pathsPathExistsResult(join(dir, '.git', 'config'))
  if (exists instanceof Error) {
    return exists
  }
  if (!exists) {
    return
  }
  const clean = githubRemoteHttpsCloneUrl(repo)
  const legacy =
    '^https://x-access-token:[^@]+@github[.]com/' + repo.replaceAll('.', '[.]') + '[.]git$'
  const check =
    await $`git -C ${dir} config --local --name-only --get-regexp ^remote[.]origin[.]url$ ${legacy}`
  if (check.exitCode === 1) {
    return
  }
  if (check.exitCode === 0) {
    const result =
      await $`git -C ${dir} config --local --replace-all remote.origin.url ${clean} ${legacy}`
    if (result.exitCode === 0) {
      return
    }
  }
  return new InternalError(
    `Cannot verify legacy GitHub credentials in ${dir}. Check the origin URL and repository permissions.`,
  )
}
