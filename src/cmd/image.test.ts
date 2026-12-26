import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, writeFile, rm, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ConfigSchema, configWrite, configLoad } from '@jib/config'
import { pathsGetPaths, pathsCredsPath } from '@jib/paths'
import { stateLoad } from '@jib/state'
import { parse } from 'yaml'

void test('image registration uses the selected registry, lets Compose wait and stores only public inputs', async (ctx) => {
  const paths = pathsGetPaths(await mkdtemp(join(tmpdir(), 'jib-registry-')))
  ctx.after(() => rm(paths.root, { recursive: true, force: true }))
  const cfg = ConfigSchema.parse({
    config_version: 4,
    credentials: { org: { provider: 'docker', registry: 'ghcr.io' } },
  })
  assert.equal(await configWrite(paths.configFile, cfg), undefined)
  const dir = pathsCredsPath(paths, 'docker', 'org')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'config.json'), '{}')
  const stub = async (command: string, script: string) =>
    writeFile(join(paths.root, command), '#!/bin/sh\n' + script + '\n', { mode: 0o700 })
  await stub(
    'docker',
    `echo "$@" >> "$JIB_ROOT/trace"
case " $* " in
 *" config "*) echo '{"services":{"app":{"image":"ghcr.io/test/app:v1"}}}' ;;
esac`,
  )
  await stub('git', 'exit 1')
  await stub('sudo', 'exit 0')
  const run = (...args: string[]) =>
    spawnSync(
      process.execPath,
      ['--import', 'tsx', 'src/main.ts', ...args, '--interactive=never'],
      {
        encoding: 'utf8',
        env: { ...process.env, JIB_ROOT: paths.root, PATH: paths.root + ':' + process.env.PATH },
      },
    )
  const added = run(
    'add',
    'demo',
    '--image',
    'ghcr.io/test/app:v1',
    '--credentials',
    'org',
    '--env',
    'ONE=sensitive-value',
    '--env',
    'TWO=two',
  )
  assert.equal(added.status, 0, added.stderr + added.stdout)
  const saved = await configLoad(paths.configFile)
  assert(!(saved instanceof Error))
  assert.deepEqual(saved.apps.demo, {
    image: 'ghcr.io/test/app:v1',
    credentials: 'org',
    domains: [],
  })
  const override = await readFile(join(paths.overridesDir, 'demo.yml'), 'utf8')
  assert.deepEqual(parse(override).services.app.env_file, [
    { path: join(paths.secretsDir, 'demo', '.env'), required: false },
  ])
  assert.doesNotMatch(override, /sensitive-value/)
  const trace = await readFile(join(paths.root, 'trace'), 'utf8')
  assert(trace.includes('--config ' + dir + ' compose'))
  assert.match(trace, / up .*--wait --wait-timeout 180\n/)
  assert.doesNotMatch(trace + JSON.stringify(saved) + added.stdout, /sensitive-value/)
  const state = await stateLoad(paths.stateDir, 'demo')
  assert(!(state instanceof Error))
  assert.deepEqual(state.services, ['app'])
  assert.equal(state.deployed_sha, 'ghcr.io/test/app:v1')
  const inUse = run('credentials', 'remove', 'org')
  assert.equal(inUse.status, 1)
  assert.match(inUse.stderr, /in use/)
  assert.equal(await configWrite(paths.configFile, cfg), undefined)
  const removed = run('credentials', 'remove', 'org')
  assert.equal(removed.status, 0, removed.stderr)
  await assert.rejects(readFile(join(dir, 'config.json')), { code: 'ENOENT' })
})
