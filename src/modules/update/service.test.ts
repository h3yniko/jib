import assert from 'node:assert/strict'
import { realpath, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { updateRunResult } from './service.ts'

async function installation(ctx: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'jib-update-'))
  ctx.after(() => rm(root, { recursive: true, force: true }))
  const prefix = join(root, 'usr/local')
  const pkg = join(prefix, 'lib/node_modules/deployjib')
  const bin = join(prefix, 'bin/jib')
  const manifest = join(pkg, 'package.json')
  await mkdir(join(prefix, 'bin'), { recursive: true })
  await mkdir(join(pkg, 'dist'), { recursive: true })
  await writeFile(join(pkg, 'dist/jib.js'), '')
  await writeFile(manifest, JSON.stringify({ name: 'deployjib', version: '0.8.3' }))
  await symlink('../lib/node_modules/deployjib/dist/jib.js', bin)
  const entrypoint = join(root, 'alias')
  await symlink(bin, entrypoint)
  return { prefix, bin, manifest, entrypoint }
}

void test('update pins npm and Linux maintenance to the same global installation', async (ctx) => {
  const { prefix, bin, manifest, entrypoint } = await installation(ctx)
  const commands: string[][] = []
  const result = await updateRunResult({
    platform: 'linux',
    uid: 0,
    systemInstall: true,
    entrypoint,
    canPrompt: false,
    async runCommand(command) {
      commands.push(command)
      if (command[0] === 'npm') {
        await writeFile(manifest, JSON.stringify({ name: 'deployjib', version: '0.8.4' }))
      }
      return 0
    },
  })
  assert.equal(result, undefined)
  assert.deepEqual(commands[0], [
    'npm',
    'install',
    '-g',
    '--prefer-online',
    '--prefix',
    prefix,
    'deployjib@latest',
  ])
  assert.deepEqual(commands.slice(1), [[bin, 'update', '--post-install', '--interactive=never']])
})

void test('a broken npm replacement stops before migrations or restart', async (ctx) => {
  const { entrypoint, bin } = await installation(ctx)
  const commands: string[][] = []
  const result = await updateRunResult({
    platform: 'linux',
    uid: 0,
    systemInstall: true,
    entrypoint,
    async runCommand(command) {
      commands.push(command)
      await rm(bin)
      return 0
    },
  })
  assert.ok(result instanceof Error)
  assert.equal(commands.length, 1)
})

void test('source checkouts cannot accidentally install another copy', async () => {
  const result = await updateRunResult({
    entrypoint: import.meta.filename,
    runCommand: () => assert.fail('unexpected command'),
  })
  assert.match(result?.message ?? '', /global npm installation/)
})

void test('interactive system updates elevate the same executable before touching npm', async (ctx) => {
  const { bin, entrypoint } = await installation(ctx)
  const commands: string[][] = []
  const options = {
    entrypoint,
    uid: 1000,
    systemInstall: true,
    runCommand(command: string[]) {
      commands.push(command)
      return Promise.resolve(0)
    },
  }
  const blocked = await updateRunResult({ ...options, canPrompt: false })
  assert.match(blocked?.message ?? '', /sudo .*jib update/)
  assert.deepEqual(commands, [])
  assert.equal(await updateRunResult({ ...options, canPrompt: true }), undefined)
  assert.deepEqual(commands, [['sudo', await realpath(bin), 'update']])
})

void test('a user installation updates its own prefix without invoking sudo or systemd', async (ctx) => {
  const { entrypoint, prefix } = await installation(ctx)
  const commands: string[][] = []
  const result = await updateRunResult({
    platform: 'linux',
    uid: 1000,
    systemInstall: false,
    entrypoint,
    runCommand(command) {
      commands.push(command)
      return Promise.resolve(0)
    },
  })
  assert.equal(result, undefined)
  assert.deepEqual(commands, [
    ['npm', 'install', '-g', '--prefer-online', '--prefix', prefix, 'deployjib@latest'],
  ])
})

void test('sudo cannot turn a user installation into a root-managed copy', async (ctx) => {
  const { entrypoint } = await installation(ctx)
  const result = await updateRunResult({
    uid: 0,
    entrypoint,
    runCommand: () => assert.fail('unexpected command'),
  })
  assert.match(result?.message ?? '', /without sudo/)
})

void test('failed migrations stop the update before the watcher restart', async (ctx) => {
  const { entrypoint, bin } = await installation(ctx)
  const commands: string[][] = []
  const result = await updateRunResult({
    platform: 'linux',
    uid: 0,
    systemInstall: true,
    entrypoint,
    postInstall: true,
    canPrompt: true,
    runCommand(command) {
      commands.push(command)
      return Promise.resolve(command[1] === 'migrate' ? 1 : 0)
    },
  })
  assert.match(result?.message ?? '', /migrate exited/)
  assert.deepEqual(commands, [[bin, 'migrate']])
})

void test('post-install runs once in the verified CLI and only restarts an active matching watcher', async (ctx) => {
  const { entrypoint, bin } = await installation(ctx)
  const commands: string[][] = []
  const options = {
    entrypoint,
    uid: 0,
    platform: 'linux' as const,
    systemInstall: true,
    postInstall: true,
    canPrompt: false,
    runCommand: async (command: string[]) => {
      commands.push(command)
      return 0
    },
  }
  for (const path of [bin, await realpath(bin), entrypoint]) {
    commands.length = 0
    const error = await updateRunResult({
      ...options,
      readWatcher: async () =>
        `ExecStart={ path=${path} ; argv[]=${path} watch ; ... }\nActiveState=active\n`,
    })
    assert.equal(error, undefined)
    assert.deepEqual(commands, [
      [bin, 'migrate', '--interactive=never'],
      ['systemctl', 'try-restart', 'jib-watcher.service'],
      [bin, 'init', '--check', '--interactive=never'],
    ])
  }
  commands.length = 0
  assert.equal(
    await updateRunResult({ ...options, readWatcher: async () => 'ActiveState=inactive\n' }),
    undefined,
  )
  assert.deepEqual(commands, [
    [bin, 'migrate', '--interactive=never'],
    [bin, 'init', '--check', '--interactive=never'],
  ])
})

void test('an old installation, missing executable or custom wrapper leaves the running watcher alone', async (ctx) => {
  const { entrypoint, bin } = await installation(ctx)
  const other = await installation(ctx)
  for (const path of [other.bin, join(other.prefix, 'missing'), process.execPath]) {
    const commands: string[][] = []
    const error = await updateRunResult({
      entrypoint,
      platform: 'linux',
      uid: 0,
      systemInstall: true,
      postInstall: true,
      canPrompt: true,
      readWatcher: async () =>
        `ActiveState=active\nExecStart={ path=${path} ; argv[]=${path} watch ; ... }`,
      runCommand: async (command) => {
        commands.push(command)
        return 0
      },
    })
    assert.match(error?.message ?? '', /Skipped restart.*ExecStart.*daemon-reload/)
    assert.deepEqual(commands, [[bin, 'migrate']])
  }
})

void test('post-install refuses user, non-Linux and non-system contexts without sudo or npm', async (ctx) => {
  const { entrypoint } = await installation(ctx)
  for (const override of [
    { uid: 1000 },
    { systemInstall: false },
    { platform: 'darwin' as const },
  ]) {
    const error = await updateRunResult({
      entrypoint,
      platform: 'linux',
      uid: 0,
      systemInstall: true,
      postInstall: true,
      ...override,
      runCommand: () => assert.fail('unexpected command'),
    })
    assert.match(error?.message ?? '', /requires the root-owned Linux/)
  }
})

void test('interactive npm handoff propagates a child failure without running another update', async (ctx) => {
  const { entrypoint, bin } = await installation(ctx)
  const commands: string[][] = []
  const error = await updateRunResult({
    entrypoint,
    platform: 'linux',
    uid: 0,
    systemInstall: true,
    canPrompt: true,
    runCommand: async (command) => {
      commands.push(command)
      return command[0] === 'npm' ? 0 : 1
    },
  })
  assert.match(error?.message ?? '', /post-install maintenance exited/)
  assert.equal(commands.length, 2)
  assert.deepEqual(commands[1], [bin, 'update', '--post-install'])
})
