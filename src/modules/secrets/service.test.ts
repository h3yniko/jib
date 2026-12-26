import assert from 'node:assert/strict'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { repairAppSecretPermissions } from '@/migrations/0016-repair-app-secret-permissions.ts'
import { secretsCreateApp, secretsReadMasked, secretsRemove, secretsUpsert } from './service.ts'

void test('app env edits replace the file and preserve shared access', async (ctx) => {
  const root = await mkdtemp(join(tmpdir(), 'jib-env-'))
  ctx.after(() => rm(root, { recursive: true, force: true }))
  const dir = join(root, 'app')
  const env = join(dir, '.env')
  assert.equal(await secretsUpsert(root, 'app', 'A', 'one'), undefined)
  assert.equal((await stat(dir)).mode & 0o7777, 0o2770)
  const first = await stat(env)
  assert.equal(first.mode & 0o777, 0o640)
  await chmod(env, 0o440)
  assert.equal(await secretsUpsert(root, 'app', 'B', 'two'), undefined)
  const second = await stat(env)
  assert.notEqual(first.ino, second.ino)
  assert.equal(await readFile(env, 'utf8'), 'A=one\nB=two\n')
  assert.equal(await secretsRemove(root, 'app', 'A'), true)
  const last = await stat(env)
  assert.notEqual(second.ino, last.ino)
  assert.equal(last.mode & 0o777, 0o640)
  assert.equal(await readFile(env, 'utf8'), 'B=two\n')
  assert.deepEqual(await readdir(dir), ['.env'])
})

void test('app permission repair is repeatable and leaves internal credentials and links alone', async (ctx) => {
  const root = await mkdtemp(join(tmpdir(), 'jib-repair-'))
  ctx.after(() => rm(root, { recursive: true, force: true }))
  const app = join(root, 'app')
  const env = join(app, '.env')
  const internal = join(root, '_jib')
  const target = join(internal, '.env')
  await mkdir(app)
  await chmod(app, 0o750)
  await writeFile(env, '# existing\nA=one\n', { mode: 0o600 })
  await mkdir(internal)
  await chmod(internal, 0o700)
  await writeFile(target, 'private', { mode: 0o600 })
  await mkdir(join(root, 'linked'))
  await symlink(target, join(root, 'linked', '.env'))
  await mkdir(join(root, 'empty'))
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal(await repairAppSecretPermissions(root), undefined)
    assert.equal((await stat(app)).mode & 0o7777, 0o2770)
    assert.equal((await stat(env)).mode & 0o777, 0o640)
    assert.equal(await readFile(env, 'utf8'), '# existing\nA=one\n')
    assert.equal((await stat(internal)).mode & 0o7777, 0o700)
    assert.equal((await stat(target)).mode & 0o777, 0o600)
  }
})

void test('editing a symlinked env never copies the target into a shared file', async (ctx) => {
  const root = await mkdtemp(join(tmpdir(), 'jib-link-'))
  ctx.after(() => rm(root, { recursive: true, force: true }))
  const env = join(root, 'app', '.env')
  const target = join(root, 'private')
  await mkdir(join(root, 'app'))
  await writeFile(target, 'A=one')
  await symlink(target, env)
  assert.ok((await secretsUpsert(root, 'app', 'B', 'two')) instanceof Error)
  assert.ok((await secretsRemove(root, 'app', 'A')) instanceof Error)
  assert.ok((await lstat(env)).isSymbolicLink())
  assert.equal(await readFile(target, 'utf8'), 'A=one')
})

void test('CLI writes are literal single-line assignments and preserve other expressions', async (ctx) => {
  const root = await mkdtemp(join(tmpdir(), 'jib-env-'))
  ctx.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'app'))
  const env = join(root, 'app', '.env')
  const existing = 'EXISTING=${USER:-demo}\n'
  await writeFile(env, existing)
  const value = ' hello$UNSET # "x"=\\test '
  assert.equal(await secretsUpsert(root, 'app', 'INPUT', value), undefined)
  assert.equal(await secretsUpsert(root, 'app', 'EMPTY', ''), undefined)
  assert.equal(
    await readFile(env, 'utf8'),
    existing + 'INPUT=" hello$$UNSET # \\"x\\"=\\\\test "\nEMPTY=\n',
  )
  for (const [key, raw] of [
    ['A=B', 'value'],
    ['A', 'bad\nB=1'],
    ['KEY', 'bad\r'],
    ['', 'empty'],
  ] as const) {
    assert((await secretsUpsert(root, 'app', key, raw)) instanceof Error)
  }
  assert(!JSON.stringify(await secretsReadMasked(root, 'app')).includes('UNSET'))
})

void test('add writes all settings together and never overwrites a concurrently created app', async (ctx) => {
  const root = await mkdtemp(join(tmpdir(), 'jib-add-env-'))
  ctx.after(() => rm(root, { recursive: true, force: true }))
  const entries = [
    { key: 'A', value: 'first' },
    { key: 'B', value: 'second' },
  ]
  assert(
    (await secretsCreateApp(root, 'demo', [...entries, { key: '', value: 'bad' }])) instanceof
      Error,
  )
  assert.deepEqual(await readdir(root), [])
  assert.equal(await secretsCreateApp(root, 'demo', entries), undefined)
  assert((await secretsCreateApp(root, 'demo', [{ key: 'A', value: 'changed' }])) instanceof Error)
  assert.equal(await readFile(join(root, 'demo', '.env'), 'utf8'), 'A=first\nB=second\n')
})
