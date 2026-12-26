import type { GitApp, Config, Source } from '@jib/config'
import type { JibError } from '@jib/errors'
import type { Paths } from '@jib/paths'
import { pathsIsExternalRepoURL, pathsPathExistsResult } from '@jib/paths'
import { sourcesGitConfigureSshKey } from '../../git.ts'
import type { DriverSourceStatus, ResolvedDriverSource, SourceDriver } from '../../types.ts'
import { githubAuthPemPath, githubAuthRefresh } from './auth.ts'
import { githubDeployKeyPaths } from './keygen.ts'
import { githubRemoteHttpsCloneUrl, githubRemoteSshCloneUrl } from './remote-url.ts'
import { githubSetup } from './setup.ts'

const AUTH_FAILURE_SNIPPETS = [
  'Permission denied (publickey)',
  'Could not read from remote repository',
  'Authentication failed',
  'Repository not found',
  'could not read Username',
  'not found in config',
]

export function githubCloneUrl(app: GitApp, cfg: Config): string {
  if (pathsIsExternalRepoURL(app.repo)) {
    return app.repo
  }
  const sourceType = app.credentials ? cfg.credentials[app.credentials]?.type : undefined
  return sourceType === 'deploy-key'
    ? githubRemoteSshCloneUrl(app.repo)
    : githubRemoteHttpsCloneUrl(app.repo)
}

export async function githubResolveSource(
  cfg: Config,
  app: GitApp,
  paths: Paths,
  signal?: AbortSignal,
): Promise<ResolvedDriverSource | JibError> {
  const external = pathsIsExternalRepoURL(app.repo)
  const auth =
    !external && app.credentials
      ? await githubAuthRefresh({ cfg, paths, signal }, app.credentials, app)
      : undefined
  if (auth instanceof Error) {
    return auth
  }
  const url = githubCloneUrl(app, cfg)
  if (auth?.token) {
    return { url, env: { httpsAuth: { url, username: 'x-access-token', token: auth.token } } }
  }
  return { url, env: auth?.sshKeyPath ? sourcesGitConfigureSshKey(auth.sshKeyPath) : {} }
}

function supportsGitHubRepo(repo: string): boolean {
  return !pathsIsExternalRepoURL(repo)
}

function isGitHubAuthFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return AUTH_FAILURE_SNIPPETS.some((snippet) => message.includes(snippet))
}

function describeGitHubSource(source: Source): string {
  return source.provider === 'github' && source.type === 'app'
    ? 'GitHub App'
    : 'GitHub deployment key'
}

async function describeGitHubStatus(
  sourceName: string,
  source: Source,
  paths: Paths,
): Promise<DriverSourceStatus> {
  const credentialPath =
    source.provider === 'github' && source.type === 'app'
      ? githubAuthPemPath(paths, sourceName)
      : githubDeployKeyPaths(paths, sourceName).privateKey
  return {
    detail:
      source.provider === 'github' && source.type === 'app'
        ? `github app (id ${source.app_id})`
        : 'github deploy-key',
    hasCredential: (await pathsPathExistsResult(credentialPath)) === true,
  }
}

export const githubDriver: SourceDriver = {
  name: 'github',
  setupLabel: 'GitHub source',
  setup: githubSetup,
  resolve: githubResolveSource,
  supportsRepo: supportsGitHubRepo,
  isAuthFailure: isGitHubAuthFailure,
  describe: describeGitHubSource,
  describeStatus: describeGitHubStatus,
}
