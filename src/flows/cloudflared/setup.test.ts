import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  cloudflaredEnableService,
  cloudflaredReadStatus,
  cloudflaredReadToken,
  cloudflaredSaveTunnelToken,
} from '@jib-module/cloudflared'
import { ConfigSchema } from '@jib/config'
import { InternalError } from '@jib/errors'
import { pathsGetPaths } from '@jib/paths'
import { initReconcileOptionalModules } from '../init/reconcile.ts'
import { initPendingOptionalModules } from '../init/registry.ts'
import { cloudflaredRunSetupResult } from './setup.ts'

void test('a token left after failed setup remains reusable without implying installation', async (testCtx) => {
  const paths = pathsGetPaths(await mkdtemp(join(tmpdir(), 'jib-tunnel-')))
  testCtx.after(() => rm(paths.root, { recursive: true, force: true }))
  const cfg = ConfigSchema.parse({ config_version: 3 })
  const failure = await cloudflaredRunSetupResult(paths, {
    promptPassword: async () => 'synthetic',
    enableService: async () => new InternalError('unit failed'),
  })
  assert(failure instanceof Error)
  assert.equal(cloudflaredReadToken(paths), 'synthetic')
  assert.equal(await initReconcileOptionalModules(cfg, paths), cfg)
  cfg.modules.cloudflared = true
  assert.equal(cloudflaredReadStatus(cfg, paths).configured, false)
  assert.deepEqual(
    initPendingOptionalModules(cfg, paths).map((mod) => mod.manifest.name),
    ['cloudflared'],
  )
  cfg.modules.cloudflared = false
  assert.deepEqual(initPendingOptionalModules(cfg, paths), [])
  const result = await cloudflaredRunSetupResult(paths, {
    promptConfirm: async () => false,
    enableService: async (_paths, replace) => {
      assert(!replace)
      return undefined
    },
  })
  assert.deepEqual(result, { status: 'configured', keptExisting: true })
})

void test('a failed rotation recreates the previous tunnel and reports the failure', async (testCtx) => {
  const paths = pathsGetPaths(await mkdtemp(join(tmpdir(), 'jib-tunnel-')))
  testCtx.after(() => rm(paths.root, { recursive: true, force: true }))
  assert.equal(await cloudflaredSaveTunnelToken(paths, 'original'), true)
  const applied: unknown[] = []
  const result = await cloudflaredRunSetupResult(paths, {
    promptConfirm: async () => true,
    promptPassword: async () => 'replacement',
    enableService: async (_paths, replace) => {
      assert(replace)
      applied.push(cloudflaredReadToken(paths))
      return applied.length === 1 ? new InternalError('readiness failed') : undefined
    },
  })
  assert(result instanceof Error)
  assert.deepEqual(applied, ['replacement', 'original'])
  assert.equal(cloudflaredReadToken(paths), 'original')
})

void test('an active systemd unit needs a ready tunnel, rotations require recreation', async () => {
  const paths = pathsGetPaths('/fixture')
  const calls: string[][] = []
  let ready = true
  const deps = {
    enable: async () => true,
    run: async (args: string[]) => {
      calls.push(args)
      ready = true
      return true
    },
    ready: async () => ready,
  }
  assert.equal(await cloudflaredEnableService(paths, false, deps), undefined)
  assert.equal(calls.length, 0)
  ready = false
  assert.equal(await cloudflaredEnableService(paths, false, deps), undefined)
  assert(!calls[0]!.includes('--force-recreate'))
  assert.equal(await cloudflaredEnableService(paths, true, deps), undefined)
  assert(calls[1]!.includes('--force-recreate'))
})
