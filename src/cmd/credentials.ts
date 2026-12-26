import { configLoadContext } from '@jib/config'
import {
  sourcesCollectStatuses,
  sourcesSetupCredentials,
  sourcesRemoveCredentials,
} from '@jib/sources'
import type { CommandModule } from 'yargs'
import { cmdCreateHandler, cmdJsonOptions, cmdWriteJson } from './handler.ts'

const credentialsCommand = {
  command: 'credentials',
  describe: 'Manage Git and container registry credentials',
  builder: (parser) =>
    parser
      .command({
        command: 'setup',
        describe: 'Configure GitHub or registry credentials',
        handler: cmdCreateHandler(async () => {
          const ctx = await configLoadContext()
          if (ctx instanceof Error) {
            return ctx
          }
          const result = await sourcesSetupCredentials(ctx)
          if (result instanceof Error) {
            return result
          }
          if (result) {
            process.stdout.write('Configured ' + result + '\n')
          }
        }),
      })
      .command({
        command: 'list',
        describe: 'List credential names and availability',
        builder: cmdJsonOptions,
        handler: cmdCreateHandler<{ json?: boolean }>(async (args) => {
          const ctx = await configLoadContext()
          if (ctx instanceof Error) {
            return ctx
          }
          const entries = await sourcesCollectStatuses(ctx.cfg, ctx.paths)
          if (args.json) {
            return cmdWriteJson(entries)
          }
          for (const row of entries) {
            process.stdout.write(
              [row.name, row.detail, row.hasCredential ? 'present' : 'missing'].join('  ') + '\n',
            )
          }
        }),
      })
      .command({
        command: 'remove <name>',
        describe: 'Delete unused credentials and local key material',
        handler: cmdCreateHandler<{ name: string }>(async (args) => {
          const ctx = await configLoadContext()
          return ctx instanceof Error ? ctx : sourcesRemoveCredentials(ctx, String(args.name))
        }),
      })
      .demandCommand(1),
  handler: () => undefined,
} satisfies CommandModule
export default credentialsCommand
