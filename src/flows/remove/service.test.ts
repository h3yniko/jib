import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { ConfigSchema, configLoad, configWrite } from '@jib/config'
import { dockerComposeFor, dockerOverridePath } from '@jib/docker'
import { InternalError } from '@jib/errors'
import { pathsGetPaths, pathsRepoPath } from '@jib/paths'
import { stateAcquireLock } from '@jib/state'
import { ingressCreateNginxOperator } from '@/modules/ingress/backends/nginx/operator.ts'
import { addRunSequence } from '../add/sequence.ts'
import { removeApp } from './service.ts'

async function fixture(testCtx: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'jib-remove-'))
  testCtx.after(() => rm(root, { recursive: true, force: true }))
  const paths = pathsGetPaths(root)
  const cfg = ConfigSchema.parse({ config_version: 3, apps: { blog: { repo: 'owner/blog' } } })
  assert.equal(await configWrite(paths.configFile, cfg), undefined)
  const repo = pathsRepoPath(paths, 'blog', 'owner/blog')
  const secrets = join(paths.secretsDir, 'blog')
  const override = dockerOverridePath(paths.overridesDir, 'blog')
  const ingress = join(paths.nginxDir, 'blog')
  for (const dir of [repo, secrets, paths.stateDir, ingress, paths.overridesDir]) {
    await mkdir(dir, { recursive: true })
  }
  const files = [
    override,
    join(repo, 'docker-compose.yml'),
    join(secrets, '.env'),
    join(paths.stateDir, 'blog.json'),
  ]
  const route = join(ingress, 'old.conf')
  for (const file of [...files, route]) {
    await writeFile(file, 'fixture')
  }
  const calls: string[][] = []
  let failure: 'nginx' | 'docker' | undefined
  const ops = {
    ingressCreateOperator: () =>
      ingressCreateNginxOperator({
        nginxDir: paths.nginxDir,
        exec: async (args) => {
          calls.push(args)
          return { ok: failure !== 'nginx', stderr: 'invalid site', stdout: '' }
        },
      }),
    dockerComposeFor: () =>
      dockerComposeFor(cfg, paths, 'blog', {
        exec: async (args) => {
          calls.push(args)
          return {
            exitCode: failure === 'docker' ? 1 : 0,
            stderr: 'daemon unavailable',
            stdout: '',
          }
        },
      }),
  }
  async function retained() {
    assert.deepEqual(await configLoad(paths.configFile), cfg)
    for (const file of files) {
      assert(existsSync(file), file)
    }
  }
  return {
    paths,
    cfg,
    calls,
    route,
    files,
    override,
    retained,
    ops,
    remove: (fail?: typeof failure) => {
      failure = fail
      return removeApp({ paths, cfg }, 'blog', ops)
    },
  }
}

void test('busy deployment blocks removal before touching ingress or Docker', async (testCtx) => {
  const setup = await fixture(testCtx)
  const unlock = await stateAcquireLock(setup.paths.locksDir, 'blog', { blocking: false })
  assert(!(unlock instanceof Error))
  try {
    const error = await setup.remove()
    assert.match(error?.message ?? '', /held by another process/)
    assert.deepEqual(setup.calls, [])
    await setup.retained()
  } finally {
    await unlock()
  }
})

void test('clear stale routes, preserve retry inputs on either failure and remove orphans without volumes', async (testCtx) => {
  const setup = await fixture(testCtx)
  const ingressError = await setup.remove('nginx')
  assert.match(ingressError?.message ?? '', /invalid site.*retry jib remove blog/)
  assert(existsSync(setup.route))
  assert.equal(setup.calls.length, 1)
  await setup.retained()
  const downError = await setup.remove('docker')
  assert.match(downError?.message ?? '', /daemon unavailable.*retry jib remove blog/)
  assert(!existsSync(setup.route))
  await setup.retained()
  setup.calls.length = 0
  assert.equal(await setup.remove(), undefined)
  assert.equal(setup.calls.length, 1)
  const args = setup.calls[0]!
  assert.deepEqual(args.slice(0, 4), ['docker', 'compose', '-p', 'jib-blog'])
  assert.deepEqual(args.slice(-2), ['down', '--remove-orphans'])
  assert(!args.includes('-v'))
  assert(!args.includes(setup.override))
  for (const file of setup.files) {
    assert(!existsSync(file))
  }
  assert.deepEqual(await configLoad(setup.paths.configFile), { ...setup.cfg, apps: {} })
})

void test('failed first deployment and failed rollback report both causes and leave the app recoverable', async (testCtx) => {
  const setup = await fixture(testCtx)
  const result = await addRunSequence(
    async () => ({
      finalApp: setup.cfg.apps.blog!,
      secretsWritten: 0,
      createdCheckout: false,
      inspectedSha: 'abc',
    }),
    async () => new InternalError('build failed'),
    () => setup.remove('docker'),
    { interrupted: false },
  )
  assert(result instanceof InternalError)
  assert.match(result.message, /build failed.*rollback failed.*daemon unavailable/)
  await setup.retained()
})

void test('rollback after Compose up tears down the project but retains a reused checkout', async (ctx) => {
  const { paths, cfg, calls, ops } = await fixture(ctx)
  const rollback = { attemptedUp: true, createdCheckout: false }
  assert.equal(await removeApp({ paths, cfg, rollback }, 'blog', ops), undefined)
  assert(calls.some((args) => args.includes('down')))
  assert(existsSync(join(pathsRepoPath(paths, 'blog', 'owner/blog'), 'docker-compose.yml')))
  assert.deepEqual(await configLoad(paths.configFile), { ...cfg, apps: {} })
})
