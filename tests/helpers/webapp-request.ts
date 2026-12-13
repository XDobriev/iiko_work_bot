import { once } from 'node:events';
import { IncomingMessage, type ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { Writable } from 'node:stream';
import type { createWebAppRequestHandler } from '../../src/webapp/server.js';

/** Exercise the app's HTTP handler entirely in-process. */
export function webAppFetch(handler: ReturnType<typeof createWebAppRequestHandler>) {
  return async (path: string, init?: {
    method?: string;
    headers?: HeadersInit;
    body?: Buffer | string | Buffer[] | null;
  }): Promise<Response> => {
    const url = new URL(path, 'http://webapp.test');
    const request = new IncomingMessage(new Socket());
    request.method = init?.method ?? 'GET';
    request.url = `${url.pathname}${url.search}`;
    request.headers = Object.fromEntries(new Headers(init?.headers));
    request.headers.host ??= url.host;
    if (Array.isArray(init?.body)) {
      for (const chunk of init.body) request.push(chunk);
    } else if (init?.body) {
      request.push(init.body);
    }
    request.push(null);

    const chunks: Buffer[] = [];
    const headers = new Headers();
    let status = 200;
    const response = Object.assign(new Writable({
      write(chunk: Buffer, _encoding, callback) {
        chunks.push(chunk);
        callback();
      }
    }), {
      setHeader(name: string, value: string) {
        headers.set(name, value);
      },
      writeHead(code: number, fields?: Record<string, string>) {
        status = code;
        for (const [name, value] of Object.entries(fields ?? {})) headers.set(name, value);
      }
    });
    const finished = once(response, 'finish');
    await handler(request, response as unknown as ServerResponse);
    await finished;
    const body = chunks.length ? Buffer.concat(chunks) : null;
    return new Response(body, { status, headers });
  };
}
