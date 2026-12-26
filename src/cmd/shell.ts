import { dockerExecApp, dockerRunApp } from '@jib/docker'
import type { CommandModule } from 'yargs'
import { cmdCreateHandler } from './handler.ts'

const cliShellCommands = [
  { name: 'exec', describe: 'Execute command in a running container', run: dockerExecApp },
  { name: 'run', describe: 'Run a one-off command in a new container', run: dockerRunApp },
].map(
  ({ name, describe, run }) =>
    ({
      command: `${name} <app> [service] [cmd..]`,
      describe,
      builder: (yargs) =>
        yargs
          .parserConfiguration({ 'unknown-options-as-args': true, 'populate--': true })
          .positional('app', { type: 'string', describe: 'App name' })
          .positional('service', {
            type: 'string',
            describe: 'Compose service (auto-detected for single-service apps)',
          })
          .positional('cmd', {
            type: 'string',
            array: true,
            describe: 'Command to execute after --',
          }),
      handler: cmdCreateHandler((args) => {
        const cmd = Array.isArray(args.cmd) ? args.cmd.map(String) : []
        const separator = process.argv.indexOf('--')
        if (separator !== -1) {
          cmd.push(...process.argv.slice(separator + 1))
        }
        return run({
          app: String(args.app),
          service: typeof args.service === 'string' ? args.service : '',
          cmd,
        })
      }),
    }) satisfies CommandModule,
)
export default cliShellCommands
