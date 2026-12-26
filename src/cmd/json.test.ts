import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ConfigSchema, configWrite } from '@jib/config'
import { pathsGetPaths } from '@jib/paths'
import { secretsUpsert } from '@jib/secrets'
import { stateEmpty, stateSave } from '@jib/state'

void test('read-only CLI JSON is parseable, scoped, masked, and uses structured errors', async (ctx) => {
  const paths = pathsGetPaths(await mkdtemp(join(tmpdir(), 'jib-json-')))
  ctx.after(() => rm(paths.root, { recursive: true, force: true }))
  const cfg = ConfigSchema.parse({
    config_version: 4,
    credentials: { org: { provider: 'github', type: 'deploy-key' } },
    apps: { demo: { repo: 'org/demo', credentials: 'org', domains: [{ host: 'demo.test' }] } },
  })
  assert.equal(await configWrite(paths.configFile, cfg), undefined)
  const state = stateEmpty('demo')
  state.services = ['backend', 'migrate']
  state.routes = [{ host: 'demo.test', service: 'backend', port: 3000, host_port: 20001 }]
  assert.equal(await stateSave(paths.stateDir, 'demo', state), undefined)
  await mkdir(paths.secretsDir, { recursive: true })
  assert.equal(
    await secretsUpsert(paths.secretsDir, 'demo', 'SECRET', 'synthetic-test-value'),
    undefined,
  )
  const rows = [
    {
      Service: 'backend',
      State: 'running',
      Health: 'healthy',
      Status: 'Up',
      Labels: { 'com.docker.compose.depends_on': 'migrate:service_completed_successfully:false' },
    },
    { Service: 'migrate', State: 'exited', Status: 'Exited (0)', ExitCode: 0 },
  ]
  await writeFile(join(paths.root, 'docker'), "#!/bin/sh\necho '" + JSON.stringify(rows) + "'\n", {
    mode: 0o700,
  })
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', ...args], {
      encoding: 'utf8',
      env: { ...process.env, JIB_ROOT: paths.root, PATH: paths.root + ':' + process.env.PATH },
    })
  const json = (...args: string[]) => {
    const result = run(...args, '--json')
    assert.equal(result.status, 0, result.stderr)
    assert.doesNotMatch(result.stdout, /synthetic-test-value|✅|⚠/)
    return JSON.parse(result.stdout)
  }
  const app = json('status', 'demo')
  assert.equal(app.healthy, true)
  assert.equal(app.services[1].completed_job, true)
  assert.equal(app.services[0].health, 'healthy')
  assert.equal(app.domains[0].host_port, 20001)
  assert.equal(json('status').apps[0].healthy, true)
  assert.equal(json('env', 'list', 'demo')[0].entries[0].key, 'SECRET')
  assert.equal(json('credentials', 'list')[0].provider, 'github')
  assert.equal(json('notifications', 'status').enabled, false)
  assert.equal(json('cloudflared', 'status').configured, false)
  for (const args of [
    ['status', 'missing'],
    ['status', '--unexpected'],
    ['env', 'delete', 'demo', 'SECRET'],
  ]) {
    const result = run(...args, '--json')
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert(JSON.parse(result.stderr).error.code)
  }
})
