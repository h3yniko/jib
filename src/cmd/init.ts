import { CliError, cliCanPrompt, cliCheckLinuxHost, cliCreateMissingInputError } from '@jib/cli'
import { configLoad } from '@jib/config'
import { pathsGetPaths } from '@jib/paths'
import { tuiIntro, tuiLog, tuiNote, tuiOutro } from '@jib/tui'
import type { ArgumentsCamelCase, CommandModule } from 'yargs'
import { initConfigureOptionalModules } from '@/flows/init/optional.ts'
import { initReconcileOptionalModules } from '@/flows/init/reconcile.ts'
import { initPendingOptionalModules } from '@/flows/init/registry.ts'
import { notificationsOfferSetup } from '@/modules/notifications/setup.ts'
import { hasBootstrapState } from '../migrations/service.ts'
import { cmdCreateHandler, cmdJsonOptions, cmdWriteJson } from './handler.ts'
import { cmdRunMigrations } from './migrate.ts'

const cliInitCommand = {
  command: 'init',
  describe: 'Initialize the server and configure optional modules',
  builder: {
    ...cmdJsonOptions,
    check: {
      type: 'boolean',
      description: 'Print pending optional module setup without making changes',
    },
  },
  handler: cmdCreateHandler(initRunCommand),
} satisfies CommandModule<Record<string, unknown>, { check?: boolean; json?: boolean }>

/** Runs optional module setup and displays its outcome. */
async function initRunCommand(args: ArgumentsCamelCase<{ check?: boolean; json?: boolean }>) {
  if (args.json && !args.check) {
    return new CliError('invalid_arguments', 'Use --json with init --check')
  }
  const paths = pathsGetPaths()
  if (args.check) {
    const linuxError = cliCheckLinuxHost('init')
    if (linuxError) {
      return linuxError
    }
    if (!hasBootstrapState(paths)) {
      return new CliError('migrate_required', 'jib is not bootstrapped yet', {
        hint: 'run `jib init` first',
      })
    }
  } else {
    const result = await cmdRunMigrations('init')
    if (result instanceof Error) {
      return result
    }
  }
  if (!args.json) {
    tuiIntro('jib init')
  }

  const loaded = await configLoad(paths.configFile)
  if (loaded instanceof Error) {
    return loaded
  }
  const config = await initReconcileOptionalModules(loaded, paths, { check: args.check === true })
  if (config instanceof Error) {
    return config
  }

  const unseen = initPendingOptionalModules(config, paths)
  const notificationsPending = config.notifications === undefined
  if (args.check || (unseen.length === 0 && !notificationsPending)) {
    const pending = [
      ...unseen.map((mod) => mod.manifest.name),
      ...(notificationsPending ? ['notifications'] : []),
    ]
    if (args.json) {
      return cmdWriteJson({ pending })
    }
    if (pending.length === 0) {
      tuiNote('No optional modules are waiting for setup.', 'Optional modules')
      tuiOutro('nothing to do')
    } else {
      tuiNote(`Pending optional modules: ${pending.join(', ')}`, 'Optional modules')
      tuiOutro('run `jib init` to configure them')
    }
    return
  }

  if (unseen.length > 0) {
    tuiNote(
      `Choose which optional pieces you want Jib to manage now.\n${unseen
        .map((mod) => `${mod.manifest.name}: ${mod.manifest.description ?? mod.manifest.name}`)
        .join('\n')}`,
      'Optional modules',
    )
  }

  if (!cliCanPrompt()) {
    return cliCreateMissingInputError('missing optional module choices for jib init', [
      ...unseen.map((mod) => ({
        field: mod.manifest.name,
        message: 'set true or false in config, or rerun interactively',
      })),
      ...(notificationsPending
        ? [
            {
              field: 'notifications',
              message: 'run sudo jib notifications setup or set notifications: false',
            },
          ]
        : []),
    ])
  }

  const configureError = await initConfigureOptionalModules(config, paths, unseen)
  if (configureError instanceof Error) {
    return configureError
  }
  if (notificationsPending) {
    const error = await notificationsOfferSetup({ paths })
    if (error) {
      // Optional messaging must not undo otherwise successful host setup.
      tuiLog.warning(`Notification setup not completed: ${error.message}`)
      tuiNote('Retry later: sudo jib notifications setup', 'Notifications')
    }
  }
  const finalConfig = await configLoad(paths.configFile)
  if (finalConfig instanceof Error) {
    return finalConfig
  }
  tuiOutro('modules configured')
  tuiNote('Next: run `jib status` to confirm services are healthy.', 'Next steps')
}

export default cliInitCommand
