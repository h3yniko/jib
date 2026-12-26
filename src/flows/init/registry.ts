import {
  cloudflaredReadStatus,
  cloudflaredInstallResult,
  manifest as cloudflaredManifest,
  cloudflaredUninstallResult,
} from '@jib-module/cloudflared'
import {
  watcherInstallResult,
  manifest as watcherManifest,
  watcherUninstallResult,
} from '@jib-module/watcher'
import type { Config } from '@jib/config'
import { ingressInstall, manifest as ingressManifest, ingressUninstall } from '@jib/ingress'
import type { Paths } from '@jib/paths'
import { cloudflaredRunSetup } from '../cloudflared/setup.ts'
import type { FirstPartyModule } from './types.ts'

/** Bundled modules and their install, setup, and uninstall hooks. */
const MODULES: readonly FirstPartyModule[] = [
  {
    manifest: watcherManifest,
    install: watcherInstallResult,
    uninstall: watcherUninstallResult,
  },
  {
    manifest: ingressManifest,
    install: ingressInstall,
    uninstall: ingressUninstall,
  },
  {
    manifest: cloudflaredManifest,
    install: cloudflaredInstallResult,
    setup: ({ paths }) => cloudflaredRunSetup(paths),
    uninstall: cloudflaredUninstallResult,
  },
]

/** Offer first-time setup and repair without overriding an explicit opt-out. */
export function initPendingOptionalModules(config: Config, paths: Paths): FirstPartyModule[] {
  return MODULES.filter(({ manifest }) => {
    if (manifest.required) {
      return false
    }
    const enabled = config[manifest.name] as boolean | undefined
    return (
      enabled === undefined ||
      (enabled &&
        manifest.name === 'cloudflared' &&
        !cloudflaredReadStatus(config, paths).configured)
    )
  })
}
