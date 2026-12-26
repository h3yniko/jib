import { configLoad } from '@jib/config'
import { loggingCreateLogger } from '@jib/logging'
import { pathsGetPaths } from '@jib/paths'
import type { ArgumentsCamelCase, CommandModule } from 'yargs'
import { watcherRunPollCycle, watcherRunPoller } from '@/flows/deploy/poller.ts'
import { cmdCreateHandler } from './handler.ts'

const cliWatchCommand = {
  command: 'watch',
  // Hidden from CLI help because systemd invokes this internal worker command.
  describe: false,
  builder: {
    once: { type: 'boolean', description: 'Run one poll cycle and exit' },
  },
  handler: cmdCreateHandler(watchRunCommand),
} satisfies CommandModule<Record<string, unknown>, { once?: boolean }>

/** Runs the internal watch worker once or continuously until it is aborted. */
async function watchRunCommand(args: ArgumentsCamelCase<{ once?: boolean }>) {
  const paths = pathsGetPaths()
  const log = loggingCreateLogger('watch')
  const getConfig = () => configLoad(paths.configFile)

  const abort = new AbortController()
  const shutdown = () => abort.abort()
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
  try {
    const deps = { paths, getConfig, log, signal: abort.signal }
    return args.once ? await watcherRunPollCycle(deps) : await watcherRunPoller(deps, abort.signal)
  } finally {
    process.off('SIGTERM', shutdown)
    process.off('SIGINT', shutdown)
  }
}

export default cliWatchCommand
