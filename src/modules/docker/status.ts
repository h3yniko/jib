import { InternalError } from '@jib/errors'
import { z } from 'zod'
import { $ } from '@/libs/shell'
import { dockerProjectName } from './compose.ts'

export interface DockerContainerStatus {
  service: string
  state: string
  status: string
  health?: string | undefined
  completedJob: boolean
}

/** Owns Compose's project naming, JSON/JSON-lines variants, and status error mapping. */
export async function dockerCollectContainerStatus(
  app: string,
): Promise<DockerContainerStatus[] | InternalError> {
  try {
    const res = await $({
      timeout: '10s',
    })`docker compose -p ${dockerProjectName(app)} ps --all --format json`
    if (res.exitCode !== 0) {
      return new InternalError('container status unavailable')
    }
    const stdout = res.stdout.trim()
    if (!stdout) {
      return []
    }
    const rows: unknown = stdout.startsWith('[')
      ? JSON.parse(stdout)
      : stdout
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
    return dockerParseContainerStatus(rows)
  } catch (error) {
    return new InternalError('container status unavailable', { cause: error })
  }
}

/** Normalizes the containers returned by one Compose project. */
export function dockerParseContainerStatus(rows: unknown): DockerContainerStatus[] | InternalError {
  const parsed = z
    .array(
      z.object({
        Service: z.string(),
        State: z.string(),
        Status: z.string(),
        Health: z.string().nullish(),
        ExitCode: z.number().int().optional(),
        Labels: z.union([z.string(), z.record(z.string())]).nullish(),
      }),
    )
    .safeParse(rows)
  if (!parsed.success) {
    return new InternalError('container status unavailable: invalid Docker response')
  }

  const jobs = new Set<string>()
  const label = 'com.docker.compose.depends_on'
  for (const { Labels } of parsed.data) {
    // Compose flattens labels with commas, but depends_on also uses commas between dependencies.
    const dependencies =
      typeof Labels === 'string'
        ? Labels.split(/,(?=[^,=]+=)/)
            .find((entry) => entry.startsWith(`${label}=`))
            ?.slice(label.length + 1)
        : Labels?.[label]
    for (const dependency of dependencies?.split(',') ?? []) {
      const [service, condition] = dependency.split(':')
      if (service && condition === 'service_completed_successfully') {
        jobs.add(service)
      }
    }
  }

  return parsed.data.map((row) => ({
    service: row.Service,
    state: row.State,
    status: row.Status,
    health: row.Health || /\((?:health: )?(starting|healthy|unhealthy)\)/.exec(row.Status)?.[1],
    completedJob: row.State === 'exited' && row.ExitCode === 0 && jobs.has(row.Service),
  }))
}
