import { type Config, configParseDuration } from '@jib/config'
import { InternalError, type JibError } from '@jib/errors'
import type { Logger } from '@jib/logging'
import type { Paths } from '@jib/paths'
import { sourcesProbe } from '@jib/sources'
import { stateAcquireLock, stateLoad, stateSave } from '@jib/state'
import { deployRun } from '@/flows/deploy/run.ts'

const defaultDeps = {
  probe: sourcesProbe,
  deploy: deployRun,
  acquireLock: stateAcquireLock,
  load: stateLoad,
  save: stateSave,
}

/** Parses `poll_interval`, defaulting to 5 minutes only for invalid raw strings. */
export function watcherParsePollInterval(raw: string): number {
  return configParseDuration(raw) ?? 5 * 60_000
}
interface PollAppContext {
  cfg: Config
  paths: Paths
  log: Logger
}

/** Skips the latest automatic attempt and current deployed revision across watcher restarts. */
export async function watcherPollApp(
  ctx: PollAppContext,
  appName: string,
  deps = defaultDeps,
): Promise<InternalError | undefined> {
  const { cfg, paths, log } = ctx
  const app = cfg.apps[appName]
  if (!app || !app.repo || app.repo === 'local') {
    return
  }
  try {
    const source = await deps.probe(cfg, paths, { app: appName })
    if (source instanceof Error) {
      return new InternalError(`probe ${appName}: ${source.message}`, { cause: source })
    }
    if (!source) {
      return
    }
    const release = await deps.acquireLock(paths.locksDir, appName, { blocking: false })
    if (release instanceof Error) {
      return release
    }
    try {
      const state = await deps.load(paths.stateDir, appName)
      if (state instanceof Error) {
        return state
      }
      if (source.sha === state.deployed_sha || source.sha === state.last_auto_attempted_sha) {
        return
      }
      // Record before deploying: crashes and failed preparation must not restart the retry loop.
      state.last_auto_attempted_sha = source.sha
      const saveError = await deps.save(paths.stateDir, appName, state)
      if (saveError) {
        return saveError
      }
    } finally {
      await release()
    }
    log.info(`${appName}: attempting revision ${source.sha.slice(0, 7)}`)
    const result = await deps.deploy(ctx, { app: appName, trigger: 'auto', ref: source.sha })
    if (result instanceof Error) {
      return new InternalError(
        `deploy ${appName}: ${result.message}; automatic retries paused for ${source.sha.slice(0, 7)}; push a new revision or run "jib deploy ${appName}" to retry`,
        { cause: result },
      )
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return new InternalError(`poll ${appName}: ${message}`, { cause: error })
  }
}

export interface PollerDeps {
  paths: Paths
  getConfig: () => Promise<Config | JibError> | Config | JibError
  log: Logger
}

/** Runs one polling cycle, returning a config-read error when one occurs. */
export async function watcherRunPollCycle(deps: PollerDeps): Promise<JibError | undefined> {
  const cfg = await watcherGetConfig(deps)
  if (cfg instanceof Error) {
    return cfg
  }
  for (const name of Object.keys(cfg.apps)) {
    const error = await watcherPollApp({ cfg, paths: deps.paths, log: deps.log }, name)
    if (error) {
      deps.log.warn(`${name}: poll error: ${error.message}`)
    }
  }
}

/** Runs polling cycles until aborted, returning a typed config-read error when one occurs. */
export async function watcherRunPoller(
  deps: PollerDeps,
  abort: AbortSignal,
): Promise<JibError | undefined> {
  while (!abort.aborted) {
    const cfg = await watcherGetConfig(deps)
    if (cfg instanceof Error) {
      return cfg
    }
    if (abort.aborted) {
      return
    }
    const cycle = await watcherRunPollCycle({
      ...deps,
      getConfig: () => cfg,
    })
    if (cycle instanceof Error) {
      return cycle
    }
    await sleepUntilNextPoll(watcherParsePollInterval(cfg.poll_interval), abort)
  }
}

/** Reads the current config and converts unexpected loader throws to an internal error. */
async function watcherGetConfig(deps: PollerDeps): Promise<Config | JibError> {
  try {
    return await deps.getConfig()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return new InternalError(`load watcher config: ${message}`, { cause: error })
  }
}

function sleepUntilNextPoll(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms)
    const onAbort = () => {
      clearTimeout(timer)
      done()
    }
    function done() {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}
