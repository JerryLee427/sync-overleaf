import { createServer } from 'node:net';

const discoveryPorts = [42861, 42862, 42863, 42864, 42865, 42866, 42867, 42868];

export function isConnectionHealthCheck(request) {
  const url = new URL(request.url());
  return request.method() === 'HEAD' &&
    discoveryPorts.includes(Number(url.port)) &&
    url.href === 'http://127.0.0.1:' + url.port + '/overleaf-sync-health';
}

// The packaged extensions use the regular loopback ports. Check that none
// belong to a running user session before an isolated browser starts looking.
// Run test:pair serially so the test hosts never discover each other.
export async function assertConnectionTestPortsFree() {
  const servers = [];
  try {
    for (const port of discoveryPorts) {
      const server = createServer((socket) => socket.destroy());
      try {
        await new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen({ host: '127.0.0.1', port, exclusive: true }, resolve);
        });
      } catch (error) {
        throw new Error(
          error.code === 'EADDRINUSE'
            ? 'Cannot run isolated connection tests. Close active browser connections and free 127.0.0.1:' + port + '.'
            : 'Cannot verify isolated connection test port 127.0.0.1:' + port + '.',
          { cause: error },
        );
      }
      servers.push(server);
    }
  } finally {
    await Promise.all(servers.map((server) => new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    })));
  }
}
