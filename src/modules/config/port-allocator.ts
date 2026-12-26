import net from 'node:net'
import { InternalError } from '@jib/errors'

const DEFAULT_RANGE: [number, number] = [20000, 29999]

/** Reserve the first loopback port absent from both deployment state and the host. */
export async function configAllocatePort(
  used: ReadonlySet<number>,
): Promise<number | InternalError> {
  const [lo, hi] = DEFAULT_RANGE
  for (let port = lo; port <= hi; port++) {
    if (used.has(port)) {
      continue
    }
    if (!(await configIsPortFree(port))) {
      continue
    }
    return port
  }
  return new InternalError(
    `no free port in managed range ${lo}-${hi}: all ${hi - lo + 1} ports in use`,
  )
}

/**
 * Resolves true iff `port` on `host` can be bound right now. Never rejects:
 * any synchronous throw from `server.listen` (e.g. invalid host, EACCES on a
 * privileged port) is caught and treated as "port not free" so the allocator
 * can fall through to the next candidate instead of exploding.
 */
async function configIsPortFree(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.once('error', () => resolve(false))
    server.once('listening', () => {
      server.close(() => resolve(true))
    })
    try {
      server.listen(port, host)
    } catch {
      resolve(false)
    }
  })
}
