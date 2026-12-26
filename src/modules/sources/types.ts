import type { GitApp, App, Config, Source } from '@jib/config'
import type { JibError } from '@jib/errors'
import type { Logger } from '@jib/logging'
import type { Paths } from '@jib/paths'
import type { GitEnv } from './git.ts'

export interface SourceTarget {
  signal?: AbortSignal | undefined
  app: string
  repo?: string | undefined
  branch?: string | undefined
  source?: string | undefined
}

export interface PreparedSource {
  workdir: string
  sha: string
}

export interface InspectionCheckout extends PreparedSource {
  created: boolean
}

export interface SourceProbe {
  branch: string
  workdir: string
  sha: string
}

export interface ResolvedSource {
  app: App
  branch: string
  env: GitEnv
  ref: string
  url: string
  workdir: string
}

export interface ResolvedDriverSource {
  env: GitEnv
  url: string
}

export interface SourceSetupOption {
  value: string
  label: string
}

export interface SourceSelectOption {
  value: string
  label: string
  hint?: string
}

export interface SourceStatus {
  name: string
  provider: string
  detail: string
  hasCredential: boolean
}

export interface DriverSourceStatus {
  detail: string
  hasCredential: boolean
}

export interface SourceSetupContext {
  config: Config
  logger: Logger
  paths: Paths
}

export interface SourceDriver {
  name: string
  setupLabel?: string
  setup?: (ctx: SourceSetupContext) => Promise<string | JibError | null>
  resolve(
    cfg: Config,
    app: GitApp,
    paths: Paths,
    signal?: AbortSignal,
  ): Promise<ResolvedDriverSource | JibError>
  supportsRepo(repo: string): boolean
  isAuthFailure(error: unknown): boolean
  describe(source: Source): string
  describeStatus(sourceName: string, source: Source, paths: Paths): Promise<DriverSourceStatus>
}
