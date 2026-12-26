import assert from 'node:assert/strict'
import test from 'node:test'
import { InternalError } from '@jib/errors'
import { cloudflaredUpgrade } from '@/modules/cloudflared/upgrade.ts'
import { packagesParseUpdates } from '@/modules/update/packages.ts'
import { updateMaintenance, updateCheck } from './update.ts'

const list = `Listing...
nginx/noble-updates,noble-security 1.24.0-2ubuntu7.23 amd64 [upgradable from: 1.24.0-2ubuntu7.22]
docker-ce/noble 5:29.1 amd64 [upgradable from: 5:29.0]
docker-compose-plugin/noble 5.1 amd64 [upgradable from: 5.0]
curl/noble-security 2 amd64 [upgradable from: 1]
unrelated/noble 2 amd64 [upgradable from: 1]`

void test('only infrastructure packages are offered, other security updates are reported', () => {
  const { updates, security } = packagesParseUpdates(list)
  assert.deepEqual(
    updates.map((item) => item.name),
    ['nginx', 'docker-ce', 'docker-compose-plugin'],
  )
  assert.deepEqual(updates[1], { name: 'docker-ce', current: '5:29.0', candidate: '5:29.1' })
  assert.deepEqual(security, ['curl'])
})

void test(
  'checks, noninteractive updates and declined offers cannot install anything',
  { skip: process.platform !== 'linux' },
  async () => {
    const calls: string[] = []
    const deps: NonNullable<Parameters<typeof updateMaintenance>[1]> = {
      managed: async () => true,
      checkJib: async () => {
        calls.push('npm')
        return { current: '1.0.3', candidate: '2.0.0' }
      },
      packagesRefresh: async () => {
        calls.push('refresh')
        return undefined
      },
      packagesCheck: async () => {
        calls.push('list')
        return packagesParseUpdates(list)
      },
      cloudflaredCheckUpdate: async () => ({ current: '2026.3.0', candidate: '2026.10.2' }),
      confirm: async ({ initialValue }) => {
        assert.equal(initialValue, false)
        calls.push('confirm')
        return false
      },
      packagesInstall: () => assert.fail('unexpected apt install'),
      cloudflaredUpgrade: () => assert.fail('unexpected docker pull'),
    }
    assert.deepEqual(await updateCheck(deps), {
      jib: { current: '1.0.3', candidate: '2.0.0' },
      cloudflared: { current: '2026.3.0', candidate: '2026.10.2' },
      packages: packagesParseUpdates(list),
    })
    assert.deepEqual(calls, ['npm', 'list'])
    calls.length = 0
    assert.equal(await updateMaintenance({ check: true, prompt: true }, deps), undefined)
    assert.equal(await updateMaintenance({ check: false, prompt: false }, deps), undefined)
    assert.deepEqual(calls, ['npm', 'list', 'list'])
    calls.length = 0
    assert.equal(await updateMaintenance({ check: false, prompt: true }, deps), undefined)
    assert.deepEqual(calls, ['refresh', 'list', 'confirm', 'confirm', 'confirm', 'confirm'])

    // A failed refresh must leave the independent tunnel offer available.
    calls.length = 0
    deps.packagesRefresh = async () => {
      calls.push('refresh')
      return new InternalError('apt unavailable')
    }
    assert.equal(await updateMaintenance({ check: false, prompt: true }, deps), undefined)
    assert.deepEqual(calls, ['refresh', 'confirm'])
  },
)

for (const failure of ['none', 'version', 'replica', 'primary', 'up']) {
  void test('tunnel upgrade, failure at ' + failure, async () => {
    const steps: string[] = []
    const result = await cloudflaredUpgrade('/compose.yml', '2026.12.2', {
      async version() {
        return failure === 'version' ? '2026.12.3' : '2026.12.2'
      },
      async run(args) {
        const action = args[0] === 'compose' ? args[3] : args[0]
        assert.ok(action)
        steps.push(action)
        return action !== failure
      },
      async ready(name, version) {
        assert.equal(version, '2026.12.2')
        const step = name === 'jib-cloudflared-upgrade' ? 'replica' : 'primary'
        steps.push(step)
        return step !== failure
      },
    })
    const start = ['pull', 'run', 'replica']
    if (failure === 'version') {
      assert.deepEqual(steps, ['pull'])
      assert.match(result?.message ?? '', /Running tunnel unchanged/)
    } else if (failure === 'replica') {
      assert.deepEqual(steps, [...start, 'stop'])
      assert.ok(result instanceof Error)
    } else if (failure === 'none') {
      assert.deepEqual(steps, [...start, 'up', 'primary', 'stop'])
      assert.equal(result, undefined)
    } else {
      assert.match(result?.message ?? '', /Left jib-cloudflared-upgrade running/)
      assert.ok(!steps.includes('stop'))
    }
  })
}
