import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AppSchema, ConfigSchema } from '@jib/config'
import { pathsGetPaths, pathsManagedComposePath } from '@jib/paths'
import { dockerComposeFor } from './compose-for.ts'
import { dockerCreateCompose } from './compose.ts'
import { dockerRealExec } from './exec.ts'
import { dockerValidateModel } from './model.ts'
import { dockerBuildOverride } from './override.ts'
import { dockerParseComposeServices } from './parse.ts'

void test('only explicit zero exits succeed with captured and inherited output', async () => {
  for (const capture of [true, false]) {
    assert.equal((await dockerRealExec(['sh', '-c', 'exit 0'], { capture })).exitCode, 0)
    assert.equal((await dockerRealExec(['sh', '-c', 'exit 7'], { capture })).exitCode, 7)
    assert.notEqual((await dockerRealExec(['sh', '-c', 'kill -TERM $$'], { capture })).exitCode, 0)
  }
  assert.notEqual((await dockerRealExec(['/nonexistent/jib-test'], { capture: true })).exitCode, 0)
})

void test('managed routes need a matching selected loopback TCP backend, legacy routes need a publication', () => {
  const domain = { host: 'demo.example', port: 20001, container_port: 80, service: 'web' }
  const app = AppSchema.parse({ repo: 'local', services: ['web'], domains: [domain] })
  const port = { published: '20001', target: 80, host_ip: '127.0.0.1' }
  const web = { ports: [port] }
  assert.deepEqual(
    dockerBuildOverride('demo', [{ name: 'web', ports: [{ host: 20001, container: 80 }] }]).services
      .web!.ports,
    ['127.0.0.1:20001:80'],
  )
  assert.equal(dockerValidateModel(app, { services: { web } }), undefined)
  for (const services of [
    { old: web },
    { web: {} },
    { web: { ports: [{ ...port, protocol: 'udp' }] } },
    { web: { ports: [{ ...port, target: 81 }] } },
    { web: { ports: [{ ...port, host_ip: '0.0.0.0' }] } },
    { web: { ...web, volumes: [{ type: 'bind', source: 'private-value' }] } },
  ]) {
    const error = dockerValidateModel(app, { services })
    assert(error instanceof Error)
    assert(!error.message.includes('private-value'))
  }
  const selected = { ...app, services: ['api'] }
  assert(dockerValidateModel(selected, { services: { api: {}, web } }) instanceof Error)
  assert.equal(
    dockerValidateModel(selected, { services: { api: { depends_on: { web: {} } }, web } }),
    undefined,
  )
  const legacy = AppSchema.parse({ repo: 'local', domains: [{ host: 'old.example', port: 20001 }] })
  assert.equal(
    dockerValidateModel(legacy, {
      services: { web: { ports: [{ target: 80, published: 20001 }] } },
    }),
    undefined,
  )
  assert(dockerValidateModel(legacy, { services: { web, duplicate: web } }) instanceof Error)
  assert(dockerValidateModel(legacy, { services: { web: {} } }) instanceof Error)
})

void test('an image app must resolve to its configured image without ambiguity', () => {
  const app = AppSchema.parse({ repo: 'local', image: 'redis:7' })
  const service = { image: 'redis:7', volumes: [{ type: 'volume' }] }
  assert.equal(dockerValidateModel(app, { services: { app: service } }), undefined)
  assert(dockerValidateModel(app, { services: { app: { image: 'redis:6' } } }) instanceof Error)
  assert(
    dockerValidateModel(app, { services: { app: service, another: service } }) instanceof Error,
  )
})

void test('only a managed Dockerfile scaffold changes the Compose project directory', () => {
  const paths = pathsGetPaths('/demo')
  for (const file of ['nested/compose.yml', pathsManagedComposePath(paths, 'demo')]) {
    const cfg = ConfigSchema.parse({
      config_version: 3,
      apps: { demo: { repo: 'local', compose: [file] } },
    })
    const compose = dockerComposeFor(cfg, paths, 'demo')
    assert(!(compose instanceof Error))
    assert.equal(compose.baseArgs().includes('--project-directory'), file.startsWith('/'))
  }
})

void test('down ignores stale overrides and removes orphans without deleting volumes', async () => {
  const calls: string[][] = []
  const compose = dockerCreateCompose({
    app: 'demo',
    dir: '/demo',
    files: ['base.yml'],
    override: 'package.json',
    exec: async (args) => {
      calls.push(args)
      return { stdout: '', stderr: '', exitCode: 0 }
    },
  })
  assert(compose.baseArgs().includes('package.json'))
  assert.equal(await compose.down(), undefined)
  assert.deepEqual(calls, [
    ['docker', 'compose', '-p', 'jib-demo', '-f', 'base.yml', 'down', '--remove-orphans'],
  ])
})

void test('runtime and build hints use input names, defaults and escaped dollars', async (ctx) => {
  const root = await mkdtemp(join(tmpdir(), 'jib-hints-'))
  ctx.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(
    join(root, 'docker-compose.yml'),
    JSON.stringify({
      services: {
        web: {
          environment: {
            PUBLIC_URL: '${DEMO_ENDPOINT:-fallback}',
            KEY: null,
            LITERAL: '$$IGNORED',
          },
          build: { args: ['OUTPUT=$INPUT', 'PASSTHROUGH', 'EMPTY=', 'ALIAS=${REAL:?required}'] },
        },
      },
    }),
  )
  const [service] = dockerParseComposeServices(root)
  assert.deepEqual(service?.envRefs, ['DEMO_ENDPOINT', 'KEY'])
  assert.deepEqual(service?.buildArgRefs, ['INPUT', 'PASSTHROUGH', 'REAL'])
})
