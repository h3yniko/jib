import { InternalError } from '@jib/errors'
import { $ } from '@/libs/shell'

interface ShellOutput {
  exitCode: number | null
  stdout: string
  stderr: string
}

export interface GitEnv {
  GIT_SSH_COMMAND?: string
  httpsAuth?: { url: string; username: string; token: string }
}

/** Distinguishes zx process output from a Jib error; zx output also extends Error. */
function isShellOutput(value: ShellOutput | InternalError): value is ShellOutput {
  return typeof value === 'object' && value !== null && 'exitCode' in value
}

/** Maps a non-zero Git process result to an internal error. */
function commandFailure(
  out: ShellOutput | InternalError,
  label: string,
): InternalError | undefined {
  if (!isShellOutput(out)) {
    return out
  }
  if (out.exitCode === 0) {
    return undefined
  }
  const detail =
    out.stderr.toString().trim() ||
    out.stdout.toString().trim() ||
    `command exited with code ${out.exitCode}`
  return new InternalError(detail ? `${label}: ${detail}` : label)
}

/** Runs one Git command without throwing for a non-zero process exit. */
async function run(
  args: string[],
  env: GitEnv = {},
  dir?: string,
  signal?: AbortSignal,
): Promise<ShellOutput | InternalError> {
  const { httpsAuth, ...overrides } = env
  const mergedEnv = { ...process.env, ...overrides } as Record<string, string>
  const command = dir ? ['git', '-C', dir, ...args] : ['git', ...args]
  let encoded = ''
  if (httpsAuth) {
    const { url, username, token } = httpsAuth
    encoded = Buffer.from(`${username}:${token}`).toString('base64')
    // Process-only Git config. Reset inherited headers/helpers, restrict credentials
    // to this repository and never forward the header across redirects.
    const scope = `http.${url}`
    Object.assign(mergedEnv, {
      GIT_CONFIG_COUNT: '4',
      GIT_CONFIG_KEY_0: `${scope}.extraHeader`,
      GIT_CONFIG_VALUE_0: '',
      GIT_CONFIG_KEY_1: `${scope}.extraHeader`,
      GIT_CONFIG_VALUE_1: `Authorization: Basic ${encoded}`,
      GIT_CONFIG_KEY_2: `${scope}.followRedirects`,
      GIT_CONFIG_VALUE_2: 'false',
      GIT_CONFIG_KEY_3: 'credential.helper',
      GIT_CONFIG_VALUE_3: '',
      GIT_TERMINAL_PROMPT: '0',
    })
    for (const name of Object.keys(mergedEnv)) {
      if (name.startsWith('GIT_TRACE') || name === 'GIT_CURL_VERBOSE') {
        delete mergedEnv[name]
      }
    }
  }
  try {
    if (signal?.aborted) {
      return new InternalError('Git probe cancelled')
    }
    const result = await $({
      env: mergedEnv,
      quiet: true,
      ...(args[0] === 'ls-remote' ? { timeout: '30s' as const } : {}),
      ...(signal ? { signal } : {}),
    })`${command}`
    if (httpsAuth) {
      const redact = (text: string) =>
        text.replaceAll(encoded, '[redacted]').replaceAll(httpsAuth.token, '[redacted]')
      return {
        exitCode: result.exitCode,
        stdout: redact(result.stdout),
        stderr: redact(result.stderr),
      }
    }
    return result
  } catch (error) {
    if (httpsAuth) {
      return new InternalError(`git ${args[0] ?? 'command'}: cannot run authenticated Git command`)
    }
    const message = error instanceof Error ? error.message : String(error)
    return new InternalError(`git ${args[0] ?? 'command'}: ${message}`, { cause: error })
  }
}

/** Clones a repo into `dir`, returning a typed git error on failure. */
export async function sourcesGitClone(
  url: string,
  dir: string,
  opts: { branch?: string; env?: GitEnv } = {},
): Promise<InternalError | undefined> {
  const args = ['clone']
  if (opts.branch) {
    args.push('--branch', opts.branch, '--single-branch')
  }
  args.push(url, dir)
  const failure = commandFailure(await run(args, opts.env ?? {}), 'git clone')
  if (failure) {
    return failure
  }
  await markSafeDirectory(dir)
}

/** Adds a shared checkout to Git's safe-directory list as a best-effort compatibility step. */
async function markSafeDirectory(dir: string): Promise<void> {
  await run(['config', '--global', '--add', 'safe.directory', dir])
}

/** Fetches `ref` from `origin`, or all refs when `ref` is empty. */
export async function sourcesGitFetch(
  dir: string,
  ref = '',
  env: GitEnv = {},
): Promise<InternalError | undefined> {
  const args = ref ? ['fetch', 'origin', ref] : ['fetch', 'origin']
  return commandFailure(await run(args, env, dir), 'git fetch')
}

/** Checks out `ref` in an existing local checkout. */
export async function sourcesGitCheckout(
  dir: string,
  ref: string,
): Promise<InternalError | undefined> {
  return commandFailure(await run(['checkout', ref], {}, dir), `git checkout ${ref}`)
}

/** Returns the current `HEAD` SHA for a local checkout. */
export async function sourcesGitCurrentSha(dir: string): Promise<string | InternalError> {
  const result = await run(['rev-parse', 'HEAD'], {}, dir)
  const failure = commandFailure(result, 'git rev-parse')
  if (failure) {
    return failure
  }
  if (!isShellOutput(result)) {
    return result
  }
  return result.stdout.toString().trim()
}

/** Returns the SHA recorded in `FETCH_HEAD` after a fetch. */
export async function sourcesGitFetchedSha(dir: string): Promise<string | InternalError> {
  const result = await run(['rev-parse', 'FETCH_HEAD'], {}, dir)
  const failure = commandFailure(result, 'git rev-parse FETCH_HEAD')
  if (failure) {
    return failure
  }
  if (!isShellOutput(result)) {
    return result
  }
  return result.stdout.toString().trim()
}

/** Resolves the SHA for `ref` without creating a local checkout. */
export async function sourcesGitLsRemote(
  url: string,
  ref = 'HEAD',
  env: GitEnv = {},
  signal?: AbortSignal,
): Promise<string | InternalError> {
  const result = await run(['ls-remote', url, ref], env, undefined, signal)
  const failure = commandFailure(result, 'git ls-remote')
  if (failure) {
    return failure
  }
  if (!isShellOutput(result)) {
    return result
  }
  const first = result.stdout.toString().trim().split('\n')[0] ?? ''
  return (first.split('\t')[0] ?? '').trim()
}

/** Resolves the remote default branch, if the remote reports one. */
export async function sourcesGitDefaultBranch(
  url: string,
  env: GitEnv = {},
  signal?: AbortSignal,
): Promise<string | InternalError | undefined> {
  const result = await run(['ls-remote', '--symref', url, 'HEAD'], env, undefined, signal)
  const failure = commandFailure(result, 'git ls-remote --symref')
  if (failure) {
    return failure
  }
  if (!isShellOutput(result)) {
    return result
  }
  for (const line of result.stdout.toString().split('\n')) {
    const match = /^ref:\s+refs\/heads\/([^\t]+)\tHEAD$/.exec(line.trim())
    if (match?.[1]) {
      return match[1]
    }
  }
  return undefined
}

/** Returns true when `dir` is already a Git worktree. */
export async function sourcesGitIsRepo(dir: string): Promise<boolean> {
  const result = await run(['rev-parse', '--git-dir'], {}, dir)
  return isShellOutput(result) && result.exitCode === 0
}

/** Returns true when `origin` is configured for `dir`. */
export async function sourcesGitHasRemote(dir: string): Promise<boolean> {
  const result = await run(['remote', 'get-url', 'origin'], {}, dir)
  return isShellOutput(result) && result.exitCode === 0
}

/** Updates the configured `origin` URL for an existing checkout. */
export async function sourcesGitSetRemoteUrl(
  dir: string,
  url: string,
): Promise<InternalError | undefined> {
  return commandFailure(
    await run(['remote', 'set-url', 'origin', url], {}, dir),
    'git remote set-url',
  )
}

/** Builds an SSH env override that pins Git to the chosen private key. */
export function sourcesGitConfigureSshKey(keyPath: string): GitEnv {
  return {
    GIT_SSH_COMMAND: `ssh -i ${keyPath} -o StrictHostKeyChecking=accept-new`,
  }
}
