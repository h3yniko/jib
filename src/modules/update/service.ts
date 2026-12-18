import { readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { cliCanPrompt, cliIsSystemPath } from '@jib/cli'
import { InternalError } from '@jib/errors'
import { consola } from 'consola'
import { $ } from '@/libs/shell'

const PACKAGE_NAME = 'deployjib'
const ENTRY_SUFFIX = '/lib/node_modules/deployjib/dist/jib.js'
const WATCHER_SERVICE = 'jib-watcher.service'

type UpdateCommandRunner = (command: string[]) => Promise<number>

interface UpdateRunDeps {
  entrypoint?: string
  platform?: NodeJS.Platform
  packageSpec?: string
  uid?: number
  canPrompt?: boolean
  systemInstall?: boolean
  runCommand?: UpdateCommandRunner
  postInstall?: boolean
  readWatcher?: typeof readWatcher
}

/** Runs a subprocess with inherited stdio and returns its exit code. */
async function updateRunCommand(command: string[]): Promise<number> {
  const proc = await $({ stdio: 'inherit' })`${command}`
  return proc.exitCode ?? 1
}

/** Runs one command and converts a non-zero exit into an update error. */
async function updateRunChecked(
  run: UpdateCommandRunner,
  command: string[],
  label: string,
): Promise<undefined | InternalError> {
  const code = await run(command)
  return code === 0 ? undefined : new InternalError(`${label} exited with status ${code}`)
}

async function installedVersion(prefix: string, bin: string): Promise<string | InternalError> {
  const pkg = join(prefix, 'lib/node_modules', PACKAGE_NAME)
  if ((await realpath(bin)) !== join(pkg, 'dist/jib.js')) {
    return new InternalError(`Unexpected jib executable at ${bin}`)
  }
  const manifest = JSON.parse(await readFile(join(pkg, 'package.json'), 'utf8'))
  if (manifest.name !== PACKAGE_NAME || typeof manifest.version !== 'string') {
    return new InternalError(`Invalid deployjib installation at ${pkg}`)
  }
  return manifest.version
}

/** Start post-install work only in the new CLI so one version owns the whole sequence. */
async function updateInstallPackage(deps: UpdateRunDeps): Promise<undefined | InternalError> {
  const {
    entrypoint = process.argv[1],
    packageSpec = 'deployjib@latest',
    uid = process.getuid?.(),
    platform = process.platform,
    runCommand: run = updateRunCommand,
  } = deps
  if (!entrypoint) {
    return new InternalError('Cannot locate the running jib executable')
  }
  const executable = await realpath(entrypoint)
  if (!executable.endsWith(ENTRY_SUFFIX)) {
    return new InternalError('jib update requires a global npm installation of deployjib')
  }
  const prefix = executable.slice(0, -ENTRY_SUFFIX.length) || '/'
  const bin = join(prefix, 'bin/jib')
  const before = await installedVersion(prefix, bin)
  if (before instanceof Error) {
    return before
  }
  const systemInstall = deps.systemInstall ?? cliIsSystemPath(executable)
  const canPrompt = deps.canPrompt ?? cliCanPrompt()
  if (deps.postInstall) {
    if (uid !== 0 || !systemInstall || platform !== 'linux') {
      return new InternalError(
        'Post-install maintenance requires the root-owned Linux system installation.',
      )
    }
    return finishUpdate(deps, bin, executable, canPrompt)
  }
  if (uid === 0 && !systemInstall) {
    return new InternalError('Run jib update as the owner of this user installation, without sudo.')
  }
  if (uid !== 0 && systemInstall) {
    if (!canPrompt) {
      return new InternalError(`System installation. Run sudo ${bin} update`)
    }
    return updateRunChecked(run, ['sudo', executable, 'update'], 'jib update')
  }
  // npm's default global prefix can differ from the running installation.
  const installError = await updateRunChecked(
    run,
    ['npm', 'install', '-g', '--prefer-online', '--prefix', prefix, packageSpec],
    'npm install',
  )
  if (installError) {
    return installError
  }
  const after = await installedVersion(prefix, bin)
  if (after instanceof Error) {
    return after
  }
  consola.info(`${bin}: ${before} -> ${after}`)
  if (platform !== 'linux') {
    return undefined
  }

  // Never elevate a user-managed npm executable for system maintenance.
  if (uid !== 0) {
    consola.info('User installation updated. Skipping system migrations and watcher restart.')
    return undefined
  }

  return updateRunChecked(
    run,
    [bin, 'update', '--post-install', ...(canPrompt ? [] : ['--interactive=never'])],
    'post-install maintenance',
  )
}

async function readWatcher() {
  const result = await $`systemctl show ${WATCHER_SERVICE} --property=ActiveState,ExecStart`
  if (result.exitCode !== 0) {
    return new InternalError(`Cannot inspect ${WATCHER_SERVICE}: ${result.stderr.trim()}`)
  }
  return result.stdout
}

async function finishUpdate(
  deps: UpdateRunDeps,
  bin: string,
  executable: string,
  canPrompt: boolean,
) {
  const { runCommand: run = updateRunCommand, readWatcher: inspect = readWatcher } = deps
  const migrateError = await updateRunChecked(
    run,
    [bin, 'migrate', ...(canPrompt ? [] : ['--interactive=never'])],
    'migrate',
  )
  if (migrateError) {
    return migrateError
  }
  const watcher = await inspect()
  if (watcher instanceof Error) {
    return watcher
  }
  const active = /^ActiveState=(\S+)/m.exec(watcher)?.[1]
  if (!active) {
    return new InternalError(`Cannot determine whether ${WATCHER_SERVICE} is active.`)
  }
  if (active === 'active') {
    // Inspect systemd's effective command, including overrides. Never rewrite a custom unit.
    const path = /^ExecStart=\{\s*path=([^;]+);/m.exec(watcher)?.[1]?.trim()
    if (!path || (await realpath(path).catch(() => undefined)) !== executable) {
      return new InternalError(
        `Skipped restart of ${WATCHER_SERVICE}. ExecStart uses ${path ?? 'an unrecognized command'}, expected ${bin}. Review systemctl cat ${WATCHER_SERVICE}, correct ExecStart, run systemctl daemon-reload and retry jib update.`,
      )
    }
    const restartError = await updateRunChecked(
      run,
      ['systemctl', 'try-restart', WATCHER_SERVICE],
      'watcher restart',
    )
    if (restartError) {
      return restartError
    }
  }
  return updateRunChecked(
    run,
    [bin, 'init', '--check', '--interactive=never'],
    'optional module check',
  )
}

/** Converts unexpected subprocess setup failures into update errors. */
function updateErrorFrom(error: unknown): InternalError {
  if (error instanceof InternalError) {
    return error
  }
  const message = error instanceof Error ? error.message : String(error)
  return new InternalError(message, { cause: error })
}

/**
 * Updates jib from npm. Inputs are injectable process dependencies for isolated tests.
 * Output is undefined on success or a typed update error; side effects replace the global npm package and run post-install checks.
 */
export async function updateRunResult(
  deps: UpdateRunDeps = {},
): Promise<undefined | InternalError> {
  try {
    return await updateInstallPackage(deps)
  } catch (error) {
    return updateErrorFrom(error)
  }
}
