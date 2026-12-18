import { existsSync } from 'node:fs'
import { cliCheckLinuxHost, cliCheckRootHost } from '@jib/cli'
import { configLoad } from '@jib/config'
import { pathsGetPaths } from '@jib/paths'
import { tuiIntro, tuiNote, tuiOutro } from '@jib/tui'
import type { CommandModule } from 'yargs'
import { runPendingMigrations } from '../migrations/service.ts'
import { cmdCreateHandler } from './handler.ts'

const cliMigrateCommand = {
  command: 'migrate',
  describe: 'Run automatic server migrations',
  handler: cmdCreateHandler(() => cmdRunMigrations('migrate')),
} satisfies CommandModule

/** Runs pending migrations and returns the migration summary or typed error. */
export async function cmdRunMigrations(command: 'init' | 'migrate') {
  const linuxError = cliCheckLinuxHost(command)
  if (linuxError) {
    return linuxError
  }
  const rootError = cliCheckRootHost(command)
  if (rootError) {
    return rootError
  }

  const paths = pathsGetPaths()
  const configExisted = existsSync(paths.configFile)
  tuiIntro('jib migrate')

  const result = await runPendingMigrations(paths)
  if (result instanceof Error) {
    return result
  }
  // Older updaters restart the watcher as soon as this command succeeds.
  if (command === 'migrate') {
    const cfg = await configLoad(paths.configFile)
    if (cfg instanceof Error) {
      return cfg
    }
  }
  tuiOutro(
    result.appliedMigrations.length > 0
      ? `applied ${result.appliedMigrations.length} migration(s)`
      : 'nothing to do',
  )
  if (result.sessionReloadGroups.length > 0) {
    const label = result.sessionReloadGroups.length === 1 ? 'group' : 'groups'
    const groups = result.sessionReloadGroups.map((group) => `\`${group}\``).join(', ')
    tuiNote(
      `You were added to new ${label}: ${groups}. Start a new login session so the memberships are active; until then, keep using \`sudo\`.`,
      'Next steps',
    )
  }

  return { ...result, configExisted }
}

export default cliMigrateCommand
