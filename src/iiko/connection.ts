import type { Socket } from 'node:net';
import { X509Certificate } from 'node:crypto';
import { Agent, ProxyAgent, buildConnector, errors } from 'undici';

// undici returns the pending socket synchronously, but its connector type declares void.
type Dial = (...args: Parameters<buildConnector.connector>) => Socket | void;

// Only retry the handshake. No HTTP bytes (including a draft POST) have
// reached the wire until the connector hands its socket to the dispatcher.
export function iikoConnector(
  connect: Dial = buildConnector({ timeout: 10_000, allowH2: false }),
  slowConnect: Dial = connect
): buildConnector.connector {
  return (options, done) => {
    if (options.httpSocket) {
      connect(options, done);
      return;
    }
    let remaining = 4;
    let finished = false;
    let next: ReturnType<typeof setTimeout> | undefined;
    const pending = new Map<Socket, ReturnType<typeof setTimeout>>();
    const attempt = () => {
      clearTimeout(next);
      remaining--;
      const dial = remaining === 0 ? slowConnect : connect;
      let active: Socket | void;
      let settled = false;
      const complete: buildConnector.Callback = (err, socket) => {
        if (finished || settled) return;
        settled = true;
        if (active) {
          clearTimeout(pending.get(active));
          pending.delete(active);
        }
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ETIMEDOUT') {
          if (pending.size) return;
          if (remaining) return attempt();
        }
        finished = true;
        clearTimeout(next);
        for (const [other, timer] of pending) {
          clearTimeout(timer);
          other.destroy();
        }
        pending.clear();
        if (err) done(err, null);
        else done(null, socket);
      };
      active = dial(options, complete);
      if (!active || settled) return;
      const opening = active;
      // Start another TCP handshake only while the route is silent. Once TCP
      // connects, leave the original 10 s TLS budget and certificate checks intact.
      if (remaining) next = setTimeout(attempt, 400);
      const deadline = setTimeout(() => {
        opening.destroy();
        complete(new errors.ConnectTimeoutError('iiko TCP connect timeout'), null);
      }, 2200);
      pending.set(opening, deadline);
      opening.once('connect', () => {
        clearTimeout(deadline);
        clearTimeout(next);
      });
    };
    attempt();
  };
}

// Keep sequential iiko calls on one socket. A default fetch pool may start
// another handshake while the previous response is being released.
export function iikoDispatcher(httpsProxy?: string, destination?: string, proxyCa?: string) {
  const pool = {
    connections: 1,
    pipelining: 1,
    keepAliveTimeout: 30_000,
    keepAliveMaxTimeout: 60_000
  };
  if (!httpsProxy && !proxyCa) return new Agent({ ...pool, connect: iikoConnector() });

  // Keep the credential out of the endpoint URL, application headers and error messages.
  try {
    const proxy = new URL(httpsProxy || '');
    if (proxy.protocol !== 'https:' || !proxy.username || !proxy.password ||
        proxy.pathname !== '/' || proxy.search || proxy.hash ||
        !destination || new URL(destination).protocol !== 'https:') throw new Error();
    const auth = decodeURIComponent(proxy.username) + ':' + decodeURIComponent(proxy.password);
    const ca = proxyCa ? new X509Certificate(Buffer.from(proxyCa, 'base64')).toString() : undefined;
    return new ProxyAgent({
      ...pool, uri: proxy.origin, token: 'Basic ' + Buffer.from(auth).toString('base64'),
      proxyTls: ca ? { ca } : undefined,
      proxyTunnel: true
    });
  } catch {
    throw new Error('Проверьте IIKO_HTTPS_PROXY и HTTPS-адрес iiko.');
  }
}
