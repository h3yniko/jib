import { CliError, cliCanPrompt, cliCheckRootHost } from '@jib/cli'
import { InternalError } from '@jib/errors'
import { updateRunResult } from '@jib/update'
import type { CommandModule } from 'yargs'
import { updateMaintenance, updateCheck } from '@/flows/update.ts'
import { cmdCreateHandler, cmdJsonOptions, cmdWriteJson } from './handler.ts'

const updateCommand = {
  command: 'update',
  describe: 'Update jib and review server updates',
  builder: {
    ...cmdJsonOptions,
    'post-install': { type: 'boolean', hidden: true },
    check: {
      type: 'boolean',
      description: 'Check for updates without installing or restarting anything',
    },
  },
  handler: cmdCreateHandler<{ check?: boolean; postInstall?: boolean; json?: boolean }>(
    async ({ check, postInstall, json }) => {
      if (json && !check) {
        return new CliError('invalid_arguments', 'Use --json with update --check')
      }
      if (json) {
        const result = await updateCheck()
        return result instanceof Error ? result : cmdWriteJson(result)
      }
      if (check) {
        return updateMaintenance({ check: true, prompt: false })
      }
      if (!postInstall) {
        return updateRunResult()
      }
      if (process.platform !== 'linux' || process.getuid?.() !== 0) {
        return new InternalError('Post-install maintenance requires root on Linux.')
      }
      const error = cliCheckRootHost('update') ?? (await updateRunResult({ postInstall: true }))
      return error ?? updateMaintenance({ check: false, prompt: cliCanPrompt() })
    },
  ),
} satisfies CommandModule<
  Record<string, unknown>,
  { check?: boolean; postInstall?: boolean; json?: boolean }
>

export default updateCommand
