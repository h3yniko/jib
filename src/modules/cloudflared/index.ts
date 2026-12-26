export const manifest = {
  name: 'cloudflared',
  description: 'Cloudflare Tunnel daemon (optional)',
} satisfies { name: string; required?: boolean; description?: string }

export { cloudflaredInstallResult } from './install.ts'
export { cloudflaredUninstallResult } from './uninstall.ts'
export {
  cloudflaredEnableConfig,
  cloudflaredReadToken,
  cloudflaredEnableService,
  cloudflaredHasTunnelToken,
  cloudflaredSaveTunnelToken,
  cloudflaredTunnelTokenPath,
} from './service.ts'
export { cloudflaredReady, CLOUDFLARED_PRIMARY } from './runtime.ts'
export { cloudflaredReadStatus, cloudflaredInstalled } from './status.ts'
export { cloudflaredExtractTunnelToken } from './token.ts'
