import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ConfigSchema, configWrite, configLoad } from '@jib/config'
import { dockerCreateCompose } from '@jib/docker'
import { pathsGetPaths } from '@jib/paths'
import { stateEmpty, stateLoad, stateSave } from '@jib/state'
import { reconcileRoutes } from './routes.ts'

void test('route reservations survive aliases, stopped apps, concurrent starts and retries without publishing host ports in YAML', async (testCtx) => {
  const paths = pathsGetPaths(await mkdtemp(join(tmpdir(), 'jib-ports-')))
  testCtx.after(() => rm(paths.root, { recursive: true, force: true }))
  const cfg = ConfigSchema.parse({
    config_version: 4,
    apps: {
      api: {
        repo: 'org/api',
        domains: [{ host: 'api.test' }, { host: 'alias.test', service: 'web', port: 3000 }],
      },
      other: { repo: 'org/other', domains: [{ host: 'other.test' }] },
      stopped: { repo: 'org/stopped', domains: [{ host: 'stopped.test' }] },
    },
  })
  const stopped = stateEmpty('stopped')
  stopped.routes = [{ host: 'stopped.test', port: 3000, service: 'web', host_port: 20000 }]
  assert.equal(await stateSave(paths.stateDir, 'stopped', stopped), undefined)
  const compose = dockerCreateCompose({
    dir: paths.root,
    app: 'api',
    files: ['compose.yml'],
    exec: async () => ({
      stdout: JSON.stringify({ services: { web: { expose: ['3000', '3000/tcp', '4000/udp'] } } }),
      stderr: '',
      exitCode: 0,
    }),
  })
  const reserve = async (name: string) => {
    const state = await stateLoad(paths.stateDir, name)
    assert(!(state instanceof Error))
    const resolved = await reconcileRoutes({ cfg, paths }, cfg.apps[name]!, state, compose)
    assert(!(resolved instanceof Error))
    return resolved.domains.map((route) => route.host_port)
  }
  const [api, other] = await Promise.all([reserve('api'), reserve('other')])
  assert(api[0] && api[0] > 20000)
  assert.equal(api[0], api[1])
  assert.notEqual(api[0], other[0])
  assert.deepEqual(await reserve('api'), api)
  assert.equal(await configWrite(paths.configFile, cfg), undefined)
  assert.deepEqual(await configLoad(paths.configFile), cfg)
  const state = await stateLoad(paths.stateDir, 'api')
  assert(!(state instanceof Error))
  assert.deepEqual(state.routes, [])
  assert.equal(state.pending_routes?.[0]?.port, 3000)
})

void test('ambiguous ports require an explicit target and never consult a previous override', async () => {
  const cfg = ConfigSchema.parse({
    config_version: 4,
    apps: { demo: { repo: 'org/demo', domains: [{ host: 'demo.test' }] } },
  })
  const compose = dockerCreateCompose({
    dir: '/',
    app: 'demo',
    files: ['compose.yml'],
    override: '/etc/hosts',
    exec: async (args) => {
      assert(!args.includes('/etc/hosts'))
      return {
        stdout: JSON.stringify({
          services: { web: { ports: [{ target: 8000 }], expose: ['9000'] } },
        }),
        stderr: '',
        exitCode: 0,
      }
    },
  })
  const result = await reconcileRoutes(
    { cfg, paths: pathsGetPaths() },
    cfg.apps.demo!,
    stateEmpty('demo'),
    compose,
  )
  assert(result instanceof Error)
  assert.match(result.message, /Specify port/)
})

void test('prepending a route preserves the stopped app’s existing host port', async (testCtx) => {
  const paths = pathsGetPaths(await mkdtemp(join(tmpdir(), 'jib-reorder-')))
  testCtx.after(() => rm(paths.root, { recursive: true, force: true }))
  const cfg = ConfigSchema.parse({
    config_version: 4,
    apps: {
      demo: {
        repo: 'org/demo',
        domains: [
          { host: 'new.test', port: 4000 },
          { host: 'old.test', port: 3000 },
        ],
      },
    },
  })
  const state = stateEmpty('demo')
  state.routes = [{ host: 'old.test', port: 3000, service: 'web', host_port: 20000 }]
  const compose = dockerCreateCompose({
    dir: paths.root,
    app: 'demo',
    files: ['compose.yml'],
    exec: async () => ({
      stdout: JSON.stringify({ services: { web: {} } }),
      stderr: '',
      exitCode: 0,
    }),
  })
  const result = await reconcileRoutes({ cfg, paths }, cfg.apps.demo!, state, compose)
  assert(!(result instanceof Error))
  assert.equal(result.domains[1]?.host_port, 20000)
  assert.notEqual(result.domains[0]?.host_port, 20000)
})
