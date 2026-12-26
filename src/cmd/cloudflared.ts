import {
  cloudflaredInstallResult,
  cloudflaredInstalled,
  cloudflaredReady,
  CLOUDFLARED_PRIMARY,
  cloudflaredEnableConfig,
  cloudflaredReadStatus,
} from '@jib-module/cloudflared'
import { configLoad } from '@jib/config'
import { ValidationError } from '@jib/errors'
import { loggingCreateLogger } from '@jib/logging'
import { pathsGetPaths } from '@jib/paths'
import { tuiIsInteractive } from '@jib/tui'
import type { CommandModule } from 'yargs'
import { cloudflaredRunSetupResult } from '@/flows/cloudflared/setup.ts'
import { cmdCreateHandler, cmdJsonOptions, cmdWriteJson } from './handler.ts'

const cliCloudflaredCommand = {
  command: 'cloudflared',
  describe: 'Manage Cloudflare Tunnel',
  builder: (parser) =>
    parser
      .command({
        command: 'setup',
        describe: 'Configure Cloudflare Tunnel token',
        handler: cmdCreateHandler(cloudflaredSetupRunCommand),
      })
      .command({
        command: 'status',
        builder: cmdJsonOptions,
        describe: 'Show Cloudflare Tunnel status',
        handler: cmdCreateHandler<{ json?: boolean }>(cloudflaredStatusRunCommand),
      })
      .demandCommand(1),
  handler: () => undefined,
} satisfies CommandModule

/** Runs Cloudflare setup and persists module enablement after successful configuration. */
async function cloudflaredSetupRunCommand() {
  const paths = pathsGetPaths()
  const config = await configLoad(paths.configFile)
  if (config instanceof Error) {
    return config
  }
  if (!cloudflaredInstalled(paths)) {
    if (process.getuid?.() !== 0 || !tuiIsInteractive()) {
      return new ValidationError(
        'Missing tunnel files. Run sudo jib cloudflared setup interactively to install them.',
      )
    }
    const error = await cloudflaredInstallResult({
      paths,
      logger: loggingCreateLogger('cloudflared'),
    })
    if (error) {
      return error
    }
  }
  const configured = await cloudflaredRunSetupResult(paths)
  if (configured instanceof Error) {
    return configured
  }
  if (configured.status === 'skipped') {
    return new ValidationError('Invalid tunnel token')
  }
  const enableError = await cloudflaredEnableConfig(paths)
  if (enableError) {
    return enableError
  }
  process.stdout.write('Cloudflare Tunnel configured.\n')
}

/** Reads Cloudflare Tunnel status and writes the text status view. */
async function cloudflaredStatusRunCommand(args: { json?: boolean }) {
  const paths = pathsGetPaths()
  const config = await configLoad(paths.configFile)
  if (config instanceof Error) {
    return config
  }
  const status = cloudflaredReadStatus(config, paths)
  const ready = status.installed && (await cloudflaredReady(CLOUDFLARED_PRIMARY, undefined, 1))
  if (args.json) {
    return cmdWriteJson({
      configured: status.configured,
      installed: status.installed,
      ready,
      enabled: status.enabled,
      token_present: status.hasToken,
    })
  }
  process.stdout.write(
    status.configured ? 'cloudflare tunnel: configured\n' : 'cloudflare tunnel: not configured\n',
  )
  process.stdout.write(
    `  installed: ${status.installed ? 'yes' : 'no'}\n  ready: ${ready ? 'yes' : 'unverified'}\n`,
  )
  process.stdout.write(`  module: ${status.enabled ? 'enabled' : 'disabled'}\n`)
  process.stdout.write(`  token:  ${status.hasToken ? 'present' : 'missing'}\n`)
}

export default cliCloudflaredCommand
