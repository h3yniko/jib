import { configLoadAppContext } from '@jib/config'
import { consola } from 'consola'
import type { ArgumentsCamelCase, CommandModule } from 'yargs'
import { deployPull } from '@/flows/deploy/pull.ts'
import { cmdCreateHandler } from './handler.ts'

const cliPullCommand = {
  command: 'pull <app>',
  describe: 'Sync the Git checkout without building or restarting containers',
  builder: {
    ref: { type: 'string', description: 'Git ref (SHA, branch, tag)' },
  },
  handler: cmdCreateHandler(pullRunCommand),
} satisfies CommandModule<Record<string, unknown>, { app: string; ref?: string }>

/** Syncs a checkout and reports the local revision. */
async function pullRunCommand(args: ArgumentsCamelCase<{ app: string; ref?: string }>) {
  const appName = String(args.app)
  const loaded = await configLoadAppContext(appName)
  if (loaded instanceof Error) {
    return loaded
  }
  const result = await deployPull(loaded, appName, args.ref)
  if (result instanceof Error) {
    return result
  }
  consola.success(`${appName} pulled @ ${result.sha.slice(0, 8)}`)
}

export default cliPullCommand
