import { type Config, configLoad, configWrite } from '@jib/config'
import { InternalError, type JibError } from '@jib/errors'
import { loggingCreateLogger } from '@jib/logging'
import type { Paths } from '@jib/paths'
import { tuiPromptConfirmResult } from '@jib/tui'
import { initRunInstallsTx } from './install.ts'
import type { FirstPartyModule, InitContext } from './types.ts'

interface OptionalModuleDeps {
  loadConfig?: (configFile: string) => Promise<Config | JibError>
  promptOptionalModule?: (mod: FirstPartyModule) => Promise<boolean | JibError>
  runInstallsTx?: typeof initRunInstallsTx
  writeConfig?: (configFile: string, config: Config) => Promise<undefined | JibError>
}

/** Rolls back one module after setup failure and logs cleanup failures at the owning init boundary. */
async function rollbackModuleInstall(mod: FirstPartyModule, ctx: InitContext): Promise<void> {
  if (!mod.uninstall || ctx.config.modules[mod.manifest.name] === true) {
    return
  }
  try {
    const error = await mod.uninstall(ctx)
    if (error instanceof Error) {
      ctx.logger.warn(`${mod.manifest.name} uninstall failed after setup error: ${error.message}`)
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    ctx.logger.warn(`${mod.manifest.name} uninstall failed after setup error: ${message}`)
  }
}

/** Persists one optional-module choice and returns the updated config or an internal error. */
export async function initPersistModuleChoice(
  configFile: string,
  name: string,
  enabled: boolean,
  deps: OptionalModuleDeps = {},
): Promise<Config | JibError> {
  const read = deps.loadConfig ?? configLoad
  const write = deps.writeConfig ?? configWrite
  try {
    const next = await read(configFile)
    if (next instanceof Error) {
      return next
    }
    next.modules[name] = enabled
    const writeResult = await write(configFile, next)
    if (writeResult instanceof Error) {
      return writeResult
    }
    return next
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return new InternalError(message, { cause: error })
  }
}

/** Installs, configures, and persists optional modules one at a time. */
export async function initConfigureOptionalModules(
  config: Config,
  paths: Paths,
  candidates: readonly FirstPartyModule[],
  deps: OptionalModuleDeps = {},
): Promise<JibError | undefined> {
  const ask = deps.promptOptionalModule
  const installTx = deps.runInstallsTx ?? initRunInstallsTx

  let current = config
  for (const mod of candidates) {
    const repair = current.modules[mod.manifest.name] === true
    const enabled = await (ask
      ? ask(mod)
      : tuiPromptConfirmResult({
          message:
            `${repair ? 'Repair' : 'Enable'} optional module "${mod.manifest.name}"? ${mod.manifest.description ?? ''}`.trim(),
          initialValue: false,
        }))
    if (enabled instanceof Error) {
      return enabled
    }
    if (!enabled && repair) {
      continue
    }
    if (!enabled) {
      const persisted = await initPersistModuleChoice(
        paths.configFile,
        mod.manifest.name,
        false,
        deps,
      )
      if (persisted instanceof Error) {
        return persisted
      }
      current = persisted
      continue
    }

    const ctx: InitContext = { config: current, logger: loggingCreateLogger('init'), paths }
    const setup = mod.setup

    if (mod.install) {
      let installError: JibError | undefined
      try {
        installError = await installTx([mod], ctx)
      } catch (error) {
        await rollbackModuleInstall(mod, ctx)
        const message = error instanceof Error ? error.message : String(error)
        return new InternalError(message, { cause: error })
      }
      if (installError) {
        await rollbackModuleInstall(mod, ctx)
        return installError
      }
    }

    if (setup) {
      try {
        const configured = await setup(ctx)
        if (!configured && mod.install) {
          await rollbackModuleInstall(mod, ctx)
        }
        if (!configured) {
          return new InternalError(`${mod.manifest.name} setup did not complete`)
        }
      } catch (error) {
        if (mod.install) {
          await rollbackModuleInstall(mod, ctx)
        }
        const message = error instanceof Error ? error.message : String(error)
        return new InternalError(message, { cause: error })
      }
    }

    const persisted = await initPersistModuleChoice(paths.configFile, mod.manifest.name, true, deps)
    if (persisted instanceof Error) {
      if (mod.install) {
        await rollbackModuleInstall(mod, ctx)
      }
      return persisted
    }
    current = persisted
  }
}
