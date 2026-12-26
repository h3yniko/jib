import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ValidationError } from '@jib/errors'
import { configLoad } from './load.ts'

void test('v4 rejects legacy controls, mixed sources and ambiguous credentials', async (ctx) => {
  const root = await mkdtemp(join(tmpdir(), 'jib-load-'))
  ctx.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'config.yml')
  for (const app of [
    {},
    { repo: 'local' },
    { repo: 'docker://redis' },
    { image: 'redis', repo: 'org/app' },
    { image: 'redis', branch: 'main' },
    { repo: 'org/app', credentials: 'missing' },
    ...['pre_deploy', 'health', 'services'].map((key) => ({ repo: 'org/app', [key]: [] })),
    { repo: 'org/app', domains: [{ host: 'x.test', host_port: 20000 }] },
  ]) {
    await writeFile(file, JSON.stringify({ config_version: 4, apps: { demo: app } }))
    assert((await configLoad(file)) instanceof ValidationError, JSON.stringify(app))
  }
  for (const version of [1, 2, 3, 5]) {
    await writeFile(file, 'config_version: ' + version)
    assert((await configLoad(file)) instanceof ValidationError)
  }
  await writeFile(file, 'config_version: 4\napps:\n  cache:\n    image: redis:alpine')
  const cfg = await configLoad(file)
  assert(!(cfg instanceof Error))
  assert.deepEqual(cfg.apps.cache, { image: 'redis:alpine', domains: [] })
})

void test('credential providers match the repository or registry and cannot be interchanged', async (ctx) => {
  const root = await mkdtemp(join(tmpdir(), 'jib-creds-'))
  ctx.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'config.yml')
  const credentials = {
    github: { provider: 'github', type: 'deploy-key' },
    docker: { provider: 'docker', registry: 'ghcr.io' },
  }
  for (const app of [
    { image: 'redis', credentials: 'github' },
    { repo: 'org/demo', credentials: 'docker' },
    { image: 'redis', credentials: 'docker' },
    { repo: 'https://example.org/demo.git', credentials: 'github' },
  ]) {
    await writeFile(file, JSON.stringify({ config_version: 4, credentials, apps: { demo: app } }))
    assert((await configLoad(file)) instanceof ValidationError)
  }
})
