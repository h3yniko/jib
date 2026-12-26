import assert from 'node:assert/strict'
import test from 'node:test'
import { dockerParseContainerStatus } from '@/modules/docker/status.ts'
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
