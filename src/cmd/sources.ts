import { configLoad } from '@jib/config'
import { pathsGetPaths } from '@jib/paths'
import { sourcesSetupRef } from '@jib/sources'
import type { CommandModule } from 'yargs'
import { cmdCreateHandler } from './handler.ts'

const cliSourcesCommand = {
  command: 'sources',
  describe: 'Manage Git sources',
  builder: (parser) =>
    parser
      .command({
        command: 'setup',
        describe: 'Set up a git source ref',
        handler: cmdCreateHandler(sourcesSetupRunCommand),
      })
      .demandCommand(1),
  handler: () => undefined,
} satisfies CommandModule

/** Runs interactive source reference setup. */
async function sourcesSetupRunCommand() {
  const paths = pathsGetPaths()
  const config = await configLoad(paths.configFile)
  if (config instanceof Error) {
    return config
  }
  const source = await sourcesSetupRef({ cfg: config, paths })
  if (source instanceof Error) {
    return source
  }
}

export default cliSourcesCommand
