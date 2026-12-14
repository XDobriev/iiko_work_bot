"""Only transport encrypted iiko TLS streams. No inbound port or configurable target."""
import asyncio
import os
import random
from pathlib import Path

from websockets.asyncio.client import connect

ENDPOINT = 'wss://iiko-bot-khamzatd.mia0.amvera.tech/iiko-connect'
TOKEN = (Path(os.environ['CREDENTIALS_DIRECTORY']) / 'relay.token').read_text().strip()


async def to_iiko(ws, writer):
    async for data in ws:
        if not isinstance(data, bytes):
            return
        writer.write(data)
        await writer.drain()


async def from_iiko(reader, ws):
    while data := await reader.read(32768):
        await ws.send(data)


async def relay(ws):
    first = await ws.recv()
    if not isinstance(first, bytes) or not first.startswith(b'\x16\x03'):
        return
    async with asyncio.timeout(7):
        reader, writer = await asyncio.open_connection('beyni.iikoweb.ru', 443)
    tasks = set()
    try:
        writer.write(first)
        await writer.drain()
        tasks = {asyncio.create_task(to_iiko(ws, writer)),
                 asyncio.create_task(from_iiko(reader, ws))}
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED, timeout=600)
    finally:
        writer.close()
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


async def worker():
    backoff = 1
    while True:
        try:
            async with connect(ENDPOINT, additional_headers={'Authorization': 'Bearer ' + TOKEN},
                               compression=None, proxy=None, max_size=262144,
                               open_timeout=10, close_timeout=2, ping_interval=20, ping_timeout=15) as ws:
                backoff = 1
                print('Session ready', flush=True)
                await relay(ws)
        except Exception as error:
            print(type(error).__name__, flush=True)
            await asyncio.sleep(backoff + random.random())
            backoff = min(backoff * 2, 30)


async def main():
    await asyncio.gather(worker(), worker(), worker())


if __name__ == '__main__':
    asyncio.run(main())
