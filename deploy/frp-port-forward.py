#!/usr/bin/env python3
"""TCP forwarder: expose an allowed public port and relay it to a local frps proxy port.

Example: public :3389 -> 127.0.0.1:2223 (frps proxy that reaches a TeleAgent cloud PC sshd).
Configure with environment variables (see frp-port-forward.service.example).
"""
import asyncio
import os

LISTEN_HOST = os.environ.get('LISTEN_HOST', '0.0.0.0')
LISTEN_PORT = int(os.environ.get('LISTEN_PORT', '3389'))
TARGET_HOST = os.environ.get('TARGET_HOST', '127.0.0.1')
TARGET_PORT = int(os.environ.get('TARGET_PORT', '2223'))


async def pipe(reader, writer):
    try:
        while True:
            data = await reader.read(65536)
            if not data:
                break
            writer.write(data)
            await writer.drain()
    except (ConnectionError, asyncio.CancelledError):
        pass
    finally:
        try:
            writer.close()
        except Exception:
            pass


async def handle(client_reader, client_writer):
    try:
        target_reader, target_writer = await asyncio.wait_for(
            asyncio.open_connection(TARGET_HOST, TARGET_PORT), timeout=10
        )
    except Exception:
        client_writer.close()
        return
    await asyncio.gather(
        pipe(client_reader, target_writer),
        pipe(target_reader, client_writer),
    )


async def main():
    server = await asyncio.start_server(handle, LISTEN_HOST, LISTEN_PORT)
    async with server:
        await server.serve_forever()


if __name__ == '__main__':
    asyncio.run(main())
