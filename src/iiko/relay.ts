import { createHash, timingSafeEqual } from 'node:crypto';
import 'dotenv/config';
import type { Server } from 'node:http';
import type { Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { createWebSocketStream, WebSocket, WebSocketServer } from 'ws';
import { errors, type buildConnector } from 'undici';

const host = 'beyni.iikoweb.ru';

// The VPS dials in. Each authenticated connection carries one end-to-end TLS stream.
export class IikoRelay {
  private readonly idle = new Set<WebSocket>();
  private readonly waiters = new Set<(ws: WebSocket) => void>();
  private readonly digest: Buffer;

  constructor(sha256: string) {
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('Проверьте IIKO_RELAY_SHA256.');
    this.digest = Buffer.from(sha256, 'hex');
  }

  attach(server: Server) {
    const sockets = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024, perMessageDeflate: false });
    server.on('upgrade', (req, socket, head) => {
      const token = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || '')?.[1];
      if (req.url !== '/iiko-connect' || !token || sockets.clients.size >= 8 ||
          !timingSafeEqual(createHash('sha256').update(token).digest(), this.digest)) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      sockets.handleUpgrade(req, socket, head, ws => {
        ws.on('error', () => ws.terminate());
        ws.once('close', () => this.idle.delete(ws));
        const first = this.waiters.values().next().value;
        if (first) first(ws);
        else this.idle.add(ws);
      });
    });
    server.once('close', () => {
      for (const ws of sockets.clients) ws.terminate();
      sockets.close();
    });
  }

  readonly connect: buildConnector.connector = (options, done) => {
    if (options.hostname !== host || options.protocol !== 'https:' ||
        (options.port && String(options.port) !== '443')) {
      done(new Error('Прокси разрешает только HTTPS к серверу iiko.'), null);
      return;
    }
    const open = (ws: WebSocket) => {
      this.waiters.delete(open);
      clearTimeout(wait);
      this.idle.delete(ws);
      const stream = createWebSocketStream(ws);
      const socket = tlsConnect({
        socket: stream as unknown as Socket, servername: host, rejectUnauthorized: true,
        ALPNProtocols: ['http/1.1']
      });
      const timer = setTimeout(() => socket.destroy(new errors.ConnectTimeoutError('iiko TLS timeout')), 10_000);
      const fail = (err: Error) => {
        clearTimeout(timer);
        socket.off('secureConnect', ready);
        done(err, null);
      };
      const ready = () => {
        clearTimeout(timer);
        socket.off('error', fail);
        done(null, socket);
      };
      socket.once('error', fail);
      socket.once('secureConnect', ready);
      socket.once('close', () => ws.terminate());
      stream.on('error', err => socket.destroy(err));
      stream.once('close', () => {
        if (!socket.destroyed) socket.destroy(new errors.SocketError('iiko relay closed'));
      });
    };
    const wait = setTimeout(() => {
      this.waiters.delete(open);
      done(new errors.ConnectTimeoutError('iiko relay unavailable'), null);
    }, 7500);
    for (const ws of this.idle) {
      if (ws.readyState === WebSocket.OPEN) return open(ws);
    }
    this.waiters.add(open);
  };
}

const digest = process.env.IIKO_RELAY_SHA256?.trim();
export const iikoRelay = digest ? new IikoRelay(digest) : undefined;
