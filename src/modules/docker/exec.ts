import { $ } from '@/libs/shell'

/** Result of a captured docker invocation. */
export interface ExecResult {
  stdout: string
  stderr: string
  exitCode: number
}

export interface ExecOpts {
  cwd?: string
  capture?: boolean
  env?: Record<string, string>
}

/** Runs Docker with injectable execution options and returns a result for every process outcome. */
export type DockerExec = (args: string[], opts: ExecOpts) => Promise<ExecResult>

/** Executes Docker and maps process-launch failures to a non-zero result instead of throwing. */
export const dockerRealExec: DockerExec = async (args, opts) => {
  const env = { ...process.env, ...opts.env } as Record<string, string>
  try {
    const result = await $({
      cwd: opts.cwd ?? process.cwd(),
      env,
      ...(opts.capture ? {} : { stdio: 'inherit' as const }),
    })`${args}`
    if (result.exitCode === null) {
      return {
        stdout: '',
        stderr: result.signal ? `terminated by ${result.signal}` : 'Docker did not exit normally',
        exitCode: 1,
      }
    }
    return {
      stdout: opts.capture ? result.stdout.trimEnd() : '',
      stderr: opts.capture ? result.stderr.trimEnd() : '',
      exitCode: result.exitCode,
    }
  } catch (error) {
    return {
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
      exitCode: 1,
    }
  }
}
