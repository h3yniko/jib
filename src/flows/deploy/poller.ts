import { type Config, configParseDuration } from '@jib/config'
import { InternalError, type JibError } from '@jib/errors'
import type { Logger } from '@jib/logging'
import type { Paths } from '@jib/paths'
import { sourcesProbe } from '@jib/sources'
import { deployRun } from '@/flows/deploy/run.ts'

/** Parses `poll_interval`, defaulting to 5 minutes only for invalid raw strings. */
export function watcherParsePollInterval(raw: string): number {
  return configParseDuration(raw) ?? 5 * 60_000
}
interface PollAppContext {
  signal?: AbortSignal | undefined
  cfg: Config
  paths: Paths
}

/** Skips the latest automatic attempt and current deployed revision across watcher restarts. */
export async function watcherPollApp(
  ctx: PollAppContext,
  appName: string,
  deps: { probe: typeof sourcesProbe; operations?: Parameters<typeof deployRun>[2] } = {
    probe: sourcesProbe,
  },
): Promise<JibError | undefined> {
  const { cfg, paths } = ctx
  const app = cfg.apps[appName]
  if (ctx.signal?.aborted || !app || !app.repo || app.repo === 'local') {
    return
  }
  try {
    const source = await deps.probe(cfg, paths, { app: appName, signal: ctx.signal })
    if (ctx.signal?.aborted) {
      return
    }
    if (source instanceof Error) {
      return new InternalError(`probe ${appName}: ${source.message}`, { cause: source })
    }
    if (!source) {
      return
    }
    const result = await deployRun(
      ctx,
      { app: appName, trigger: 'auto', ref: source.sha, signal: ctx.signal },
      deps.operations,
    )
    if (result instanceof Error) {
      return result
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
  signal?: AbortSignal
  pollApp?: typeof watcherPollApp
}

/** One-shot callers receive failed app names. Continuous polling logs and retries the next cycle. */
export async function watcherRunPollCycle(
  deps: PollerDeps,
  continuous = false,
): Promise<JibError | undefined> {
  const cfg = await watcherGetConfig(deps)
  if (cfg instanceof Error) {
    return cfg
  }
  const failed: string[] = []
  for (const name of Object.keys(cfg.apps)) {
    if (deps.signal?.aborted) {
      break
    }
    const error = await (deps.pollApp ?? watcherPollApp)(
      { cfg, paths: deps.paths, signal: deps.signal },
      name,
    )
    if (error) {
      failed.push(name)
      deps.log.warn(`${name}: poll error: ${error.message}`)
    }
  }
  if (failed.length && !continuous) {
    return new InternalError(`Polling failed for ${failed.join(', ')}`)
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
    const cycle = await watcherRunPollCycle(
      {
        ...deps,
        getConfig: () => cfg,
        signal: abort,
      },
      true,
    )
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
