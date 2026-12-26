export const addCommandOptions = {
  repo: { type: 'string', description: 'Git owner/name or remote URL' },
  image: { type: 'string', description: 'Container image, e.g. redis:alpine' },
  credentials: { type: 'string', description: 'Name of the Git or registry credentials' },
  branch: { type: 'string', description: 'Git branch to track (defaults to the repo default)' },
  ingress: {
    type: 'string',
    choices: ['direct', 'cloudflare-tunnel'],
    default: 'direct',
    description: 'Default ingress',
  },
  compose: { type: 'string', description: 'Compose files (comma-separated)' },
  persist: { type: 'string', description: 'Container path to persist for an image (repeatable)' },
  domain: {
    type: 'string',
    description:
      'host=<domain>[,port=<container port>][,service=<name>][,ingress=direct|cloudflare-tunnel] (repeatable)',
  },
  env: { type: 'string', description: 'KEY=VALUE in the managed .env file (repeatable)' },
} as const
