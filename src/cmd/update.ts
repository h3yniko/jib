import { cliCanPrompt } from '@jib/cli'
import { updateRunResult } from '@jib/update'
import type { CommandModule } from 'yargs'
import { updateMaintenance } from '@/flows/update.ts'
import { cmdCreateHandler } from './handler.ts'

const updateCommand = {
  command: 'update',
  describe: 'Update jib and review server updates',
  builder: {
    check: {
      type: 'boolean',
      description: 'Check for updates without installing or restarting anything',
    },
  },
  handler: cmdCreateHandler<{ check?: boolean }>(async ({ check }) => {
    if (check) {
      return updateMaintenance({ check: true, prompt: false })
    }
    const error = await updateRunResult()
    // System installs re-exec under sudo. Only the elevated child offers updates.
    if (error || process.platform !== 'linux' || process.getuid?.() !== 0) {
      return error
    }
    return updateMaintenance({ check: false, prompt: cliCanPrompt() })
  }),
} satisfies CommandModule<Record<string, unknown>, { check?: boolean }>

export default updateCommand
