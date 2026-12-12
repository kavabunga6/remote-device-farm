"""Accept typed pointer events for one previously authorized simulator lease."""
import asyncio
import json
import logging
import sys
import traceback
from contextlib import AsyncExitStack

from idb.common.types import DomainSocketAddress, HIDButtonType, HIDDelay, HIDDirection, HIDPress, HIDTouch, Point
from idb.grpc.client import Client
from idb.grpc.hid import event_to_grpc


async def run(udid, socket):
    async with AsyncExitStack() as connection:
        # The socket exists before the companion can describe a newly booted device.
        # Only the read-only handshake is retryable. Gesture delivery starts below.
        for attempt in range(12):
            try:
                client = await connection.enter_async_context(Client.build(
                    DomainSocketAddress(path=socket), logging.getLogger("pointer"), exchange_metadata=False))
                target = await client.describe()
                screen = target.screen_dimensions
                if not screen or not screen.width_points or not screen.height_points or not screen.density:
                    raise RuntimeError("Display is starting")
                break
            except Exception:
                await connection.aclose()
                if attempt == 11:
                    raise
                await asyncio.sleep(0.25)
        if target.udid.upper() != udid.upper():
            raise ValueError("Unexpected simulator")
        width, height = screen.width_points, screen.height_points
        if not width or not height or not (1 <= screen.density <= 8):
            raise ValueError("Invalid simulator geometry")
        # A missing pointer-up (closed tab, network loss) must release the contact.
        gesture_id = None
        point = None
        deadline = 0
        loop = asyncio.get_running_loop()
        finger = AsyncExitStack()
        connection.push_async_callback(finger.aclose)
        stream = None
        async def rotate():
            from idb.common.types import HIDOrientationType
            previous = (await client.get_orientation()).name
            physical = "PORTRAIT" if previous.startswith("LANDSCAPE") else "LANDSCAPE_LEFT"
            await client.set_orientation(HIDOrientationType[physical])

        def display_size(event):
            # describe() reports the panel's natural size even when an app
            # rotates. HID expects points in the orientation of the visible UI.
            short, long = sorted((screen.width_points, screen.height_points))
            return (long, short) if event.get("landscape") else (short, long)

        async def finish_stream():
            nonlocal stream
            if stream is not None:
                await stream.end()
                await stream.recv_message()
                await finger.aclose()
                stream = None

        async def touch(position, direction):
            nonlocal stream
            if stream is None:
                stream = await finger.enter_async_context(client.stub.hid.open())
            event = HIDPress(action=HIDTouch(point=position), direction=direction)
            await stream.send_message(event_to_grpc(event))

        stdin = asyncio.StreamReader()
        transport, _ = await loop.connect_read_pipe(lambda: asyncio.StreamReaderProtocol(stdin), sys.stdin)
        connection.callback(transport.close)
        # CoreSimulator opens its input service lazily. Wait for a harmless
        # delay to complete before advertising the channel to a real user.
        await client.send_events([HIDDelay(duration=0.001)])
        print("ok", flush=True)
        while True:
            try:
                timeout = max(0, deadline - loop.time()) if gesture_id else None
                line = await asyncio.wait_for(stdin.readline(), timeout=timeout)
            except asyncio.TimeoutError:
                await touch(point, HIDDirection.UP)
                gesture_id = None
                continue
            if not line:
                if gesture_id:
                    await touch(point, HIDDirection.UP)
                await finish_stream()
                break
            event = json.loads(line)
            # Keep pointer events ordered across releases. Finalizing an idb
            # stream after each lift can stall the next drag for hundreds of ms.
            if event["action"] != "touch" and not gesture_id:
                await finish_stream()
            if event["action"] == "touch":
                phase, incoming = event["phase"], event["gestureId"]
                if (phase == "down" and not gesture_id) or (phase != "down" and gesture_id == incoming):
                    if phase == "down":
                        width, height = display_size(event)
                    next_point = Point(x=round(event["x"] * (width - 1)), y=round(event["y"] * (height - 1)))
                    if phase == "up" and next_point != point:
                        await touch(next_point, HIDDirection.DOWN)
                    if phase != "move" or next_point != point:
                        await touch(next_point, HIDDirection.UP if phase == "up" else HIDDirection.DOWN)
                    point = next_point
                    gesture_id = None if phase == "up" else incoming
                    deadline = loop.time() + 2
                elif gesture_id is not None or phase == "down":
                    print("busy", flush=True)
                    continue
            elif gesture_id:
                # Another viewer cannot interleave a tap or swipe with this contact.
                print("busy", flush=True)
                continue
            elif event["action"] == "rotate":
                if not hasattr(client, "get_orientation") or not hasattr(client, "set_orientation"):
                    print("unsupported", flush=True)
                    continue
                await rotate()
            elif event["action"] == "home":
                await client.button(HIDButtonType.HOME, duration=0.035)
            elif event["action"] == "tap":
                await client.tap(event["x"] / screen.density, event["y"] / screen.density, duration=0.035)
            elif event["action"] == "swipe":
                width, height = display_size(event)
                if "startX" in event:
                    start = (round(event["startX"] * (width - 1)), round(event["startY"] * (height - 1)))
                    end = (round(event["endX"] * (width - 1)), round(event["endY"] * (height - 1)))
                    duration = event["durationMs"] / 1000
                else:
                    dx, dy = {"left": (-1, 0), "right": (1, 0), "up": (0, -1), "down": (0, 1)}[event["direction"]]
                    start = (round(width * (.5 - .27 * dx)), round(height * (.5 - .27 * dy)))
                    end = (round(width * (.5 + .27 * dx)), round(height * (.5 + .27 * dy)))
                    duration = 0.10
                await client.swipe(start, end, duration=duration)
            else:
                raise ValueError("Unknown pointer event")
            print("ok", flush=True)


if __name__ == "__main__":
    try:
        asyncio.run(run(*sys.argv[1:]))
    except Exception as error:
        # Report the failing operation, never pointer coordinates or RPC payloads.
        trace = traceback.extract_tb(error.__traceback__)[-1]
        print(f"error:{type(error).__name__}:{trace.name}:{trace.lineno}", flush=True)
        sys.exit(1)
