import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ConfigSchema } from '@jib/config'
import { pathsGetPaths } from '@jib/paths'
import { dockerParseContainerStatus } from '@/modules/docker/status.ts'
import { statusCollectApps } from './collect.ts'
import { statusFormatApp } from './report.ts'

const backend = {
  Service: 'backend',
  State: 'running',
  Status: 'Up 6 days (healthy)',
  Labels:
    'com.docker.compose.depends_on=db:service_healthy:false,backend-migrate:service_completed_successfully:false,com.docker.compose.project=jib-demo',
}
const migration = {
  Service: 'backend-migrate',
  State: 'exited',
  Status: 'Exited (0) 2 months ago',
  ExitCode: 0,
}

function summary(rows: unknown[]) {
  const containers = dockerParseContainerStatus(rows)
  assert(!(containers instanceof Error))
  return statusFormatApp({
    name: 'demo',
    missingServices: [],
    stateUnavailable: false,
    containers,
    sha: '',
    lastDeploy: '',
    lastDeployStatus: '',
    domains: [],
  })
}

void test('daily report accepts a successful completion dependency and shows its exit', () => {
  assert.equal(
    summary([migration, backend]),
    '✅ demo — backend-migrate: exited (Exited (0) 2 months ago), backend: running (Up 6 days (healthy))',
  )
})

void test('jobs are identified by the Compose dependency, regardless of name or label format', () => {
  const app = {
    ...backend,
    Labels: { 'com.docker.compose.depends_on': 'seed:service_completed_successfully:false' },
  }
  assert.match(summary([app, { ...migration, Service: 'seed' }]), /^✅/)
  assert.match(summary([app, migration]), /^⚠️/)
})

void test('daily report warns on failed or unconfirmed jobs and stopped services', () => {
  assert.match(summary([backend, { ...migration, ExitCode: 1, Status: 'Exited (1)' }]), /^⚠️/)
  assert.match(summary([backend, { ...migration, ExitCode: undefined }]), /^⚠️/)
  assert.match(summary([backend, { ...migration, Service: 'db' }]), /^⚠️/)
  assert.match(summary([backend, migration, { ...migration, Service: 'web' }]), /^⚠️/)
  assert.match(summary([{ ...backend, Labels: '' }, migration]), /^⚠️/)
  assert.match(summary([migration]), /^⚠️/)
})

void test('daily report still checks running services alongside successful jobs', () => {
  assert.match(summary([backend]), /^✅/)
  assert.match(summary([]), /^⚠️/)
  for (const status of ['Up 1 minute (unhealthy)', 'Up 1 second (health: starting)']) {
    assert.match(summary([{ ...backend, Status: status }, migration]), /^⚠️/)
  }
})

void test('a broken state file and a missing service are scoped to their apps', async (testCtx) => {
  const paths = pathsGetPaths(await mkdtemp(join(tmpdir(), 'jib-status-')))
  testCtx.after(() => rm(paths.root, { recursive: true, force: true }))
  await mkdir(paths.stateDir)
  await writeFile(join(paths.stateDir, 'broken.json'), '{invalid')
  const cfg = ConfigSchema.parse({
    config_version: 4,
    apps: {
      broken: { repo: 'org/demo' },
      partial: { repo: 'org/demo' },
      ok: { repo: 'org/demo' },
      implicit: { repo: 'org/demo' },
    },
  })
  await writeFile(
    join(paths.stateDir, 'partial.json'),
    JSON.stringify({ services: ['backend', 'web'] }),
  )
  await writeFile(
    join(paths.stateDir, 'ok.json'),
    JSON.stringify({ services: ['backend', 'backend-migrate'] }),
  )
  const rows = await statusCollectApps(cfg, paths, async () =>
    dockerParseContainerStatus([backend, migration, backend]),
  )
  const rendered = rows.map(statusFormatApp)
  assert.match(rendered[0]!, /^⚠️ broken .*backend: running.*state unavailable/)
  assert.match(rendered[1]!, /^⚠️ partial .*web: missing/)
  assert.match(rendered[2]!, /^✅ ok/)
  assert.match(rendered[3]!, /^✅ implicit/)
})
