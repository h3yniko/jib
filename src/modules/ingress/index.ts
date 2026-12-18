export const manifest = {
  name: 'ingress',
  required: true,
  description: 'Ingress reverse proxy (nginx backend)',
} satisfies { name: string; required?: boolean; description?: string }

export { ingressGetExec } from './exec.ts'
export { ingressCreateOperator, ingressDefaultBackend } from './backends/index.ts'
export { ingressBuildClaim, ingressApplyApp, ingressRelease } from './service.ts'
export { ingressApplyNginxConfig } from './backends/nginx/config.ts'
export { ingressWithLock } from './lock.ts'
export { ingressInstall } from './install.ts'
export { ingressUninstall } from './uninstall.ts'
export type { IngressBackend } from './backends/types.ts'
export type { ExecFn, ExecResult } from './exec.ts'
export type { IngressClaim, IngressDomain, IngressOperator, IngressProgress } from './types.ts'
