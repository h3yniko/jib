import { cliCanPrompt, cliCheckRootHost } from '@jib/cli'
import { InternalError } from '@jib/errors'
import { updateRunResult } from '@jib/update'
import type { CommandModule } from 'yargs'
import { updateMaintenance } from '@/flows/update.ts'
import { cmdCreateHandler } from './handler.ts'

const updateCommand = {
  command: 'update',
  describe: 'Update jib and review server updates',
  builder: {
    'post-install': { type: 'boolean', hidden: true },
    check: {
      type: 'boolean',
      description: 'Check for updates without installing or restarting anything',
    },
  },
  handler: cmdCreateHandler<{ check?: boolean; postInstall?: boolean }>(
    async ({ check, postInstall }) => {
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
} satisfies CommandModule<Record<string, unknown>, { check?: boolean; postInstall?: boolean }>

export default updateCommand
