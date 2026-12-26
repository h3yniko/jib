import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathsGetPaths } from '@jib/paths'
import { moveBuildArgsToEnv } from '@/migrations/0014-move-build-args-to-env.ts'
import {
  configLoad,
  configWrite,
  configValidate,
  ConfigSchema,
  NotificationsSchema,
} from './index.ts'

void test('sample config loads, compatible versions retain extension fields, newer configs cannot be overwritten', async (testCtx) => {
  const root = await mkdtemp(join(tmpdir(), 'jib-config-'))
  testCtx.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'config.yml')
  const sample = await configLoad('samples/config.yml')
  assert(!(sample instanceof Error))
  for (const version of [1, 2, 3]) {
    const raw = {
      config_version: version,
      extra: 'value',
      apps: {
        demo: {
          repo: 'local',
          extension: { key: true },
          domains: [{ host: 'example.org', port: 80, custom: 5 }],
        },
      },
    }
    await writeFile(file, JSON.stringify(raw))
    const cfg = await configLoad(file)
    assert(!(cfg instanceof Error))
    assert.equal(await configWrite(file, { ...cfg, poll_interval: '10m' }), undefined)
    const saved = await configLoad(file)
    assert(!(saved instanceof Error))
    assert.equal(saved.extra, 'value')
    assert.deepEqual(saved.apps.demo!.extension, { key: true })
    assert.equal(saved.apps.demo!.domains[0]!.custom, 5)
  }
  await writeFile(file, 'config_version: 999\n')
  assert((await configLoad(file)) instanceof Error)
  assert((await configWrite(file, { ...sample, config_version: 999 })) instanceof Error)
  assert.equal(await readFile(file, 'utf8'), 'config_version: 999\n')
})

void test('a hostname has only one owner', () => {
  const app = { repo: 'local', domains: [{ host: 'dup.example' }] }
  assert.match(
    configValidate(ConfigSchema.parse({ config_version: 3, apps: { one: app, two: app } }))
      ?.message ?? '',
    /already assigned/,
  )
})

void test('migration moves only legacy env fields and keeps unrelated extensions', async (ctx) => {
  const paths = pathsGetPaths(await mkdtemp(join(tmpdir(), 'jib-legacy-')))
  ctx.after(() => rm(paths.root, { recursive: true, force: true }))
  const app = {
    repo: 'local',
    build_args: { SAMPLE: 'literal' },
    env_file: 'old.env',
    extension: true,
  }
  await writeFile(paths.configFile, JSON.stringify({ config_version: 2, apps: { demo: app } }))
  assert.equal(await moveBuildArgsToEnv({ paths }), undefined)
  const saved = await configLoad(paths.configFile)
  assert(!(saved instanceof Error))
  assert.equal(saved.apps.demo?.extension, true)
  assert.equal(saved.apps.demo?.build_args, undefined)
  assert.equal(saved.apps.demo?.env_file, undefined)
  assert.equal(await readFile(join(paths.secretsDir, 'demo', '.env'), 'utf8'), 'SAMPLE=literal\n')
})

void test('notification setup only serializes public settings and config still retains extensions', () => {
  const settings = { chatId: '123', dailyAt: '09:00', timezone: 'UTC' }
  const input = { ...settings, botToken: 'test-only' }
  assert.deepEqual(NotificationsSchema.parse(input), settings)
  assert.equal(ConfigSchema.safeParse({ config_version: 3, notifications: input }).success, false)
  const notifications = { ...settings, extra: true }
  assert.deepEqual(
    ConfigSchema.parse({ config_version: 3, notifications }).notifications,
    notifications,
  )
})
