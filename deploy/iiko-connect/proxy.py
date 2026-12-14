"""TLS CONNECT relay for one iikoWeb origin. No request or payload logging."""
import asyncio
import hashlib
import hmac
import os
import ssl
from pathlib import Path

HOST = 'beyni.iikoweb.ru'
TARGET = f'CONNECT {HOST}:443 HTTP/1.1'.encode()


async def copy(reader, writer):
    while data := await reader.read(32768):
        writer.write(data)
        await writer.drain()


async def handle(reader, writer, digest):
    upstream = None
    tasks = set()
    try:
        async with asyncio.timeout(6):
            header = await reader.readuntil(b'\r\n\r\n')
        lines = header.split(b'\r\n')
        auth = [line.partition(b':')[2].strip() for line in lines[1:]
                if line.partition(b':')[0].lower() == b'proxy-authorization']
        if len(auth) != 1 or not hmac.compare_digest(hashlib.sha256(auth[0]).digest(), digest):
            writer.write(b'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="iiko"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
        elif lines[0] != TARGET:
            writer.write(b'HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
        else:
            try:
                async with asyncio.timeout(7):
                    remote, upstream = await asyncio.open_connection(HOST, 443)
            except OSError:
                writer.write(b'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
            else:
                writer.write(b'HTTP/1.1 200 Connection Established\r\n\r\n')
                await writer.drain()
                tasks = {asyncio.create_task(copy(reader, upstream)),
                         asyncio.create_task(copy(remote, writer))}
                await asyncio.wait(tasks, timeout=300, return_when=asyncio.FIRST_COMPLETED)
        await writer.drain()
    except (OSError, asyncio.IncompleteReadError, asyncio.LimitOverrunError):
        pass
    finally:
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        if upstream:
            upstream.close()
        writer.close()


async def main():
    credentials = Path(os.environ['CREDENTIALS_DIRECTORY'])
    digest = bytes.fromhex((credentials / 'auth.sha256').read_text().strip())
    if len(digest) != 32:
        raise ValueError('Missing CONNECT credential digest')
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    context.load_cert_chain('proxy.crt', credentials / 'proxy.key')
    server = await asyncio.start_server(
        lambda reader, writer: handle(reader, writer, digest),
        '0.0.0.0', 8443, ssl=context, limit=8192, backlog=32,
        ssl_handshake_timeout=6, ssl_shutdown_timeout=2)
    async with server:
        await server.serve_forever()


if __name__ == '__main__':
    asyncio.run(main())
