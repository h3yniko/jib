import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { ConfigSchema, configWrite } from '@jib/config'
import { dockerCreateCompose } from '@jib/docker'
import { InternalError, ValidationError } from '@jib/errors'
import { ingressApplyApp, ingressApplyNginxConfig, ingressRelease } from '@jib/ingress'
import { pathsGetPaths } from '@jib/paths'
import { stateAcquireLock, stateEmpty, stateLoad, stateSave } from '@jib/state'
import { ingressApplyNginxConfigLocked } from '@/modules/ingress/backends/nginx/config.ts'
import { ingressCreateNginxOperator } from '@/modules/ingress/backends/nginx/operator.ts'
import { reconcileApp } from './app.ts'
import { reconcileDesiredState } from './desired.ts'

const exampleModel = {
  services: {
    web: {
      image: 'blog',
      ports: [{ published: '8080', target: 80, host_ip: '127.0.0.1' }],
      environment: { URL: 'hexnickk.sh' },
    },
  },
}
async function fixtureRoutes(_ctx: unknown, app: import('@jib/config').App) {
  return { ...app, domains: app.domains.map((domain) => ({ ...domain, host_port: 8080 })) }
}
async function fixture(testCtx: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'jib-reconcile-'))
  testCtx.after(() => rm(root, { recursive: true, force: true }))
  const ctx = {
    cfg: ConfigSchema.parse({
      config_version: 4,
      apps: {
        blog: { repo: 'org/demo', domains: [{ host: 'hexnickk.sh', port: 80, service: 'web' }] },
      },
    }),
    paths: pathsGetPaths(root),
  }
  const model = structuredClone(exampleModel)
  const calls: string[][] = []
  const loadedRoutes: string[][] = []
  let reloadFails = false
  let nginxFails = false
  let upFails = false
  let buildFails = false
  const exec = async (args: string[]) => {
    calls.push(args)
    if (args.includes('reload')) {
      if (reloadFails) {
        return { ok: false, stdout: '', stderr: 'failed to reload' }
      }
      const routes = await nginxIncludedRoutes(ctx.paths.nginxDir)
      loadedRoutes.push(routes)
    }
    return { ok: !nginxFails, stdout: '', stderr: nginxFails ? 'invalid nginx config' : '' }
  }
  const compose = dockerCreateCompose({
    app: 'blog',
    dir: root,
    files: ['compose.yml'],
    exec: async (args) => {
      calls.push(args)
      const failure = (args.includes('up') && upFails) || (args.includes('build') && buildFails)
      return {
        exitCode: failure ? 1 : 0,
        stdout: JSON.stringify(model),
        stderr: failure ? 'failed' : '',
      }
    },
  })
  const deps = {
    syncOverride: async () => undefined,
    linkSecrets: async () => undefined,
    composeFor: () => compose,
    load: stateLoad,
    save: stateSave,
    routes: fixtureRoutes,
    applyIngress: (context: typeof ctx, app: string) =>
      ingressApplyApp(context, app, {
        applyGlobal: (paths: typeof ctx.paths, cfg: typeof ctx.cfg) =>
          ingressApplyNginxConfigLocked(paths, cfg, exec),
        createOperator: () =>
          ingressCreateNginxOperator({
            nginxDir: ctx.paths.nginxDir,
            exec,
            certExists: async () => false,
          }),
      }),
  }
  const run = async (rebuild = false) => {
    assert.equal(await configWrite(ctx.paths.configFile, ctx.cfg), undefined)
    return reconcileApp(ctx, { app: 'blog', workdir: root, rebuild }, deps)
  }
  const load = async () => {
    const state = await stateLoad(ctx.paths.stateDir, 'blog')
    assert(!(state instanceof Error))
    return state
  }
  return {
    ctx,
    model,
    calls,
    loadedRoutes,
    deps,
    run,
    load,
    failNginx: (value: boolean) => {
      nginxFails = value
    },
    failReload: () => {
      reloadFails = true
    },
    failUp: () => {
      upFails = true
    },
    failBuild: () => {
      buildFails = true
    },
  }
}

void test('restart replaces domains, removes old routes, and records derived state', async (testCtx) => {
  const fixtureData = await fixture(testCtx)
  assert.equal(await fixtureData.run(), undefined)
  const before = await fixtureData.load()
  fixtureData.ctx.cfg.apps.blog!.domains[0]!.host = 'niko.page'
  assert.equal(await fixtureData.run(), undefined)
  assert.deepEqual(await readdir(join(fixtureData.ctx.paths.nginxDir, 'blog')), ['niko.page.conf'])
  assert.deepEqual(fixtureData.loadedRoutes.at(-1), ['niko.page.conf'])
  const after = await fixtureData.load()
  assert.notEqual(after.applied.ingress, before.applied.ingress)
  assert.equal(after.applied.runtime, before.applied.runtime)
  assert.match(
    await readFile(join(fixtureData.ctx.paths.nginxDir, 'blog/niko.page.conf'), 'utf8'),
    /server_name niko.page;/,
  )
  fixtureData.ctx.cfg.apps.blog!.domains = []
  assert.equal(await fixtureData.run(), undefined)
  await assert.rejects(readFile(join(fixtureData.ctx.paths.nginxDir, 'blog/niko.page.conf')), {
    code: 'ENOENT',
  })
  assert.deepEqual(fixtureData.loadedRoutes.at(-1), [])
})

void test('unchanged routes avoid reloads while externally edited or missing artifacts are repaired', async (testCtx) => {
  const fixtureData = await fixture(testCtx)
  assert.equal(await fixtureData.run(), undefined)
  fixtureData.calls.length = 0
  assert.equal(await fixtureData.run(), undefined)
  assert.equal(fixtureData.calls.filter((args) => args.includes('sudo')).length, 0)
  const path = join(fixtureData.ctx.paths.nginxDir, 'blog/hexnickk.sh.conf')
  await writeFile(path, 'manual drift')
  assert.equal(await fixtureData.run(), undefined)
  assert.match(await readFile(path, 'utf8'), /server_name hexnickk.sh;/)
  await rm(path)
  assert.equal(await fixtureData.run(), undefined)
  await writeFile(join(fixtureData.ctx.paths.nginxDir, 'blog/obsolete.conf'), 'obsolete')
  assert.equal(await fixtureData.run(), undefined)
  assert.deepEqual(await readdir(join(fixtureData.ctx.paths.nginxDir, 'blog')), [
    'hexnickk.sh.conf',
  ])
})

void test('failed ingress preserves old files and applied ingress while recording runtime; retry converges', async (testCtx) => {
  const fixtureData = await fixture(testCtx)
  assert.equal(await fixtureData.run(), undefined)
  const before = await fixtureData.load()
  fixtureData.ctx.cfg.apps.blog!.domains[0]!.host = 'niko.page'
  fixtureData.model.services.web.environment.URL = 'niko.page'
  fixtureData.failNginx(true)
  assert((await fixtureData.run()) instanceof InternalError)
  const partial = await fixtureData.load()
  assert.equal(partial.applied.ingress, before.applied.ingress)
  assert.notEqual(partial.applied.runtime, before.applied.runtime)
  assert.deepEqual(await readdir(join(fixtureData.ctx.paths.nginxDir, 'blog')), [
    'hexnickk.sh.conf',
  ])
  fixtureData.failNginx(false)
  assert.equal(await fixtureData.run(), undefined)
  assert.deepEqual(await readdir(join(fixtureData.ctx.paths.nginxDir, 'blog')), ['niko.page.conf'])
})

void test('build input changes stay pending after restart and clear only after successful rebuild', async (testCtx) => {
  const fixtureData = await fixture(testCtx)
  const model = fixtureData.model as Record<string, unknown>
  model.services = {
    web: {
      image: 'blog',
      ports: [{ published: '8080', target: 80, host_ip: '127.0.0.1' }],
      build: { context: '/blog', args: { URL: 'hexnickk.sh' } },
    },
  }
  assert((await fixtureData.run()) instanceof ValidationError)
  assert.equal((await fixtureData.load()).applied.build, undefined)
  assert.equal(await fixtureData.run(true), undefined)
  const before = await fixtureData.load()
  model.services = {
    web: {
      image: 'blog',
      ports: [{ published: '8080', target: 80, host_ip: '127.0.0.1' }],
      build: { context: '/blog', args: { URL: 'niko.page' } },
    },
  }
  assert((await fixtureData.run()) instanceof ValidationError)
  assert.equal((await fixtureData.load()).applied.build, before.applied.build)
  assert.equal(await fixtureData.run(true), undefined)
  assert.notEqual((await fixtureData.load()).applied.build, before.applied.build)
  assert.equal(await fixtureData.run(), undefined)
})

void test('container, health, build, and state failures do not mark failed stages applied', async (testCtx) => {
  const fixtureData = await fixture(testCtx)
  fixtureData.failUp()
  assert((await fixtureData.run()) instanceof InternalError)
  assert.deepEqual((await fixtureData.load()).applied, {})
  assert(
    fixtureData.calls.some((args) => args.includes('--wait') && args.includes('--wait-timeout')),
  )
  const build = await fixture(testCtx)
  ;(build.model as Record<string, unknown>).services = {
    web: {
      ports: [{ published: '8080', target: 80, host_ip: '127.0.0.1' }],
      build: { context: '/blog' },
    },
  }
  build.failBuild()
  assert((await build.run(true)) instanceof InternalError)
  assert.deepEqual((await build.load()).applied, {})
  const save = await fixture(testCtx)
  save.deps.save = async () => new InternalError('state write failed')
  assert((await save.run()) instanceof InternalError)
  assert.deepEqual((await save.load()).applied, {})
  assert.equal(
    save.calls.some((args) => args.includes('sudo')),
    false,
  )
})

void test('global config changes reconcile and restore previous contents on validation failure', async (testCtx) => {
  const fixtureData = await fixture(testCtx)
  assert.equal(await fixtureData.run(), undefined)
  const path = join(fixtureData.ctx.paths.nginxDir, '00-jib-ingress.conf')
  const previous = await readFile(path, 'utf8')
  fixtureData.ctx.cfg.ingress = { max_body_size: '20m' }
  fixtureData.failNginx(true)
  assert((await fixtureData.run()) instanceof InternalError)
  assert.equal(await readFile(path, 'utf8'), previous)
  fixtureData.failNginx(false)
  assert.equal(await fixtureData.run(), undefined)
  assert.match(await readFile(path, 'utf8'), /client_max_body_size 20m;/)
})

void test('desired state is deterministic and keeps runtime env separate from build args', () => {
  const cfg = ConfigSchema.parse({ config_version: 4, apps: { blog: { repo: 'org/demo' } } })
  const app = cfg.apps.blog!
  const first = reconcileDesiredState({ cfg }, 'blog', app, {
    services: {
      web: {
        image: 'blog',
        environment: { A: 'secret' },
        build: { args: { URL: 'one' }, context: '/blog' },
      },
    },
  })
  const second = reconcileDesiredState({ cfg }, 'blog', app, {
    services: {
      web: {
        build: { context: '/blog', args: { URL: 'one' } },
        environment: { A: 'changed' },
        image: 'blog',
      },
    },
  })
  assert(!(first instanceof Error) && !(second instanceof Error))
  assert.equal(first.build, second.build)
  assert.notEqual(first.runtime, second.runtime)
  assert(!JSON.stringify(first).includes('secret'))
  assert.deepEqual(
    reconcileDesiredState({ cfg }, 'blog', app, {
      services: {
        web: {
          build: { context: '/blog', args: { URL: 'one' } },
          image: 'blog',
          environment: { A: 'secret' },
        },
      },
    }),
    first,
  )
})

void test('legacy state loads with empty applied records', async (testCtx) => {
  const fixtureData = await fixture(testCtx)
  await mkdir(fixtureData.ctx.paths.stateDir, { recursive: true })
  const legacy: Partial<ReturnType<typeof stateEmpty>> = stateEmpty('blog')
  delete legacy.applied
  await writeFile(join(fixtureData.ctx.paths.stateDir, 'blog.json'), JSON.stringify(legacy))
  assert.deepEqual((await fixtureData.load()).applied, {})
})

// Match the installed nginx include: nginxDir/*/*.conf.
async function nginxIncludedRoutes(nginxDir: string): Promise<string[]> {
  const routes: string[] = []
  for (const dir of await readdir(nginxDir, { withFileTypes: true })) {
    if (!dir.isDirectory()) {
      continue
    }
    for (const file of await readdir(join(nginxDir, dir.name))) {
      if (file.endsWith('.conf')) {
        routes.push(file)
      }
    }
  }
  return routes
}

void test('failed build, up or health leaves the previous route and state untouched', async (testCtx) => {
  for (const fail of ['failBuild', 'failUp'] as const) {
    const data = await fixture(testCtx)
    assert.equal(await data.run(true), undefined)
    const path = join(data.ctx.paths.nginxDir, 'blog', 'hexnickk.sh.conf')
    const original = await readFile(path, 'utf8')
    const before = await data.load()
    data.calls.length = 0
    data.ctx.cfg.apps.blog!.domains[0]!.host = 'other.example'
    Object.assign(data.model.services.web, { build: { context: '/blog' } })
    data[fail]()
    assert((await data.run(true)) instanceof InternalError)
    assert.equal(
      data.calls.some((args) => args.includes('sudo')),
      false,
    )
    assert.equal(await readFile(path, 'utf8'), original)
    assert.equal((await data.load()).applied.ingress, before.applied.ingress)
  }
})

void test('failed reload restores the previous app directory after nginx validation succeeds', async (testCtx) => {
  const data = await fixture(testCtx)
  assert.equal(await data.run(), undefined)
  const before = await data.load()
  data.ctx.cfg.apps.blog!.domains[0]!.host = 'other.example'
  data.failReload()
  const error = await data.run()
  assert.match(error?.message ?? '', /failed to reload/)
  assert.deepEqual(await readdir(join(data.ctx.paths.nginxDir, 'blog')), ['hexnickk.sh.conf'])
  assert.equal((await data.load()).applied.ingress, before.applied.ingress)
})

void test('global edits, app changes and removal serialize nginx and reject stale settings', async (testCtx) => {
  const { ctx } = await fixture(testCtx)
  const { paths, cfg } = ctx
  const runtime = structuredClone(ctx)
  runtime.cfg.apps.blog!.domains[0]!.host_port = 8080
  const dir = join(paths.locksDir, 'ingress')
  const exec = async () => {
    const nested = await stateAcquireLock(dir, 'global', { blocking: false })
    if (!(nested instanceof Error)) {
      await nested()
      assert.fail('nginx change did not hold the ingress lock')
    }
    assert.match(nested.message, /held by another process/)
    return { ok: true, stdout: '', stderr: '' }
  }
  const createOperator = () =>
    ingressCreateNginxOperator({ nginxDir: paths.nginxDir, exec, certExists: async () => false })
  const ops = { createOperator, applyGlobal: () => ingressApplyNginxConfigLocked(paths, cfg, exec) }
  assert.equal(await configWrite(paths.configFile, cfg), undefined)
  assert.equal(await ingressApplyApp(runtime, 'blog', ops), undefined)
  const changed = { ...cfg, ingress: { max_body_size: '20m' } }
  assert.equal(await configWrite(paths.configFile, changed), undefined)
  assert.equal(await ingressApplyNginxConfig(paths, changed, exec), undefined)
  const stale = await ingressApplyApp(runtime, 'blog', ops)
  assert.match(stale?.message ?? '', /settings changed/)
  assert.match(await readFile(join(paths.nginxDir, '00-jib-ingress.conf'), 'utf8'), /20m/)
  assert.equal(await ingressRelease(paths, 'blog', undefined, createOperator), undefined)
})
