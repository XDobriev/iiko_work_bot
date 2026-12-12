import { Agent, buildConnector } from 'undici';

// Only retry the handshake. No HTTP bytes (including a draft POST) have
// reached the wire until the connector hands its socket to the dispatcher.
export function iikoConnector(
  connect = buildConnector({ timeout: 1_500, allowH2: false }),
  slowConnect = buildConnector({ timeout: 10_000, allowH2: false })
): buildConnector.connector {
  return (options, done) => {
    let remaining = 4;
    const attempt = () => {
      remaining--;
      // Keep the normal 10 s budget for a slower route after fast retries.
      // Two read attempts still fit in 30 s (2 × (3 × 1.5 s + 10 s) + backoff).
      const dial = remaining === 0 ? slowConnect : connect;
      dial(options, (err, socket) => {
        if (!err) return done(null, socket);
        const code = (err as NodeJS.ErrnoException).code;
        if (remaining > 0 && !options.httpSocket &&
          (code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ETIMEDOUT')) {
          return attempt();
        }
        done(err, null);
      });
    };
    attempt();
  };
}

// Keep sequential iiko calls on one socket. A default fetch pool may start
// another handshake while the previous response is being released.
export function iikoDispatcher() {
  return new Agent({
    connections: 1,
    pipelining: 1,
    keepAliveTimeout: 30_000,
    keepAliveMaxTimeout: 60_000,
    connect: iikoConnector()
  });
}
