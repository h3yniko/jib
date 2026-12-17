import { realpathSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { $ } from '@/libs/shell'
import { CliError } from './errors.ts'
import { cliCanPrompt } from './runtime.ts'

/** Returns an error when a command must run on Linux. */
export function cliCheckLinuxHost(commandName: string): CliError | undefined {
  if (process.platform === 'linux') {
    return undefined
  }
  return new CliError(
    'unsupported_platform',
    `jib ${commandName} only runs on Linux target hosts`,
    {
      hint: 'install or run jib on the target Linux machine',
    },
  )
}

/** A root service must not depend on an executable replaceable by a regular user. */
export function cliIsSystemPath(path: string): boolean {
  let current = realpathSync(path)
  while (true) {
    const info = statSync(current)
    if (
      info.uid !== 0 ||
      (info.mode & 0o002) !== 0 ||
      (info.gid !== 0 && (info.mode & 0o020) !== 0)
    ) {
      return false
    }
    const parent = dirname(current)
    if (parent === current) {
      return true
    }
    current = parent
  }
}

/** Re-exec the resolved system CLI so sudo selects system Node even in an NVM shell. */
export function cliCheckRootHost(commandName: string): CliError | undefined {
  const entrypoint = process.argv[1]
  const executable = entrypoint && realpathSync(entrypoint)
  if (!executable || !cliIsSystemPath(executable)) {
    return new CliError(
      'system_install_required',
      'Jib server services require a root-owned installation.',
      {
        hint: 'Install with sudo npm install -g deployjib and run the system copy of jib.',
      },
    )
  }
  if (process.getuid?.() === 0) {
    if (!cliIsSystemPath(process.execPath)) {
      return new CliError('system_node_required', 'Run Jib with a root-owned Node.js installation.')
    }
    // Service installers persist argv[1]. Never persist a caller-controlled alias.
    process.argv[1] = executable
    return undefined
  }
  if (!cliCanPrompt()) {
    return new CliError(
      'root_required',
      `jib ${commandName} must run as root on the target machine`,
      {
        hint: 'rerun with sudo or from an interactive root shell',
      },
    )
  }

  const command = ['sudo', executable, ...process.argv.slice(2)]
  const result = $.sync({ stdio: 'inherit', nothrow: true })`${command}`
  process.exit(result.exitCode ?? 1)
}
