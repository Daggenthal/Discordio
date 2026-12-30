"""
Minimal Chrome DevTools Protocol client for Steam's CEF.

Steam's UI exposes a DevTools endpoint on 127.0.0.1:8080. Each "target" (tab)
has a websocket; this client keeps one connection per target, matches
responses to requests by id with a background reader (so concurrent calls
work and a lost message can't wedge everything), and times out every call.
"""

import asyncio
import json

from aiohttp import ClientSession, ClientTimeout, WSMsgType  # type: ignore

DEBUGGER = "http://127.0.0.1:8080"


class CDPError(Exception):
    pass


class JSError(CDPError):
    """The evaluated JavaScript threw."""


async def list_targets(timeout=3):
    async with ClientSession(timeout=ClientTimeout(total=timeout)) as s:
        async with s.get(f"{DEBUGGER}/json") as r:
            if r.status != 200:
                raise CDPError(f"DevTools /json returned HTTP {r.status}")
            return await r.json()


async def find_target(predicate, timeout=3):
    for t in await list_targets(timeout):
        if predicate(t):
            return t
    return None


class Target:
    def __init__(self, info):
        self.info = info
        self.id = info.get("id")
        self.title = info.get("title", "")
        self.url = info.get("url", "")
        self.ws_url = info.get("webSocketDebuggerUrl")
        if not self.ws_url:
            raise CDPError(f"CDP target {self.title or self.id!r} has no webSocketDebuggerUrl")
        self._session = None
        self._ws = None
        self._reader = None
        self._connect_lock = asyncio.Lock()
        self._next_id = 0
        self._pending = {}
        self._event_handlers = []

    @property
    def connected(self):
        return (self._ws is not None and not self._ws.closed
                and self._reader is not None and not self._reader.done())

    async def connect(self, timeout=5):
        async with self._connect_lock:
            if self.connected:
                return self
            await self.close()
            session = ClientSession()
            try:
                ws = await session.ws_connect(self.ws_url, timeout=timeout, max_msg_size=0)
            except Exception:
                await session.close()
                raise
            self._session = session
            self._ws = ws
            self._reader = asyncio.get_running_loop().create_task(self._read())
            return self

    async def close(self):
        reader, self._reader = self._reader, None
        ws, self._ws = self._ws, None
        session, self._session = self._session, None
        if reader and not reader.done():
            reader.cancel()
        try:
            if ws is not None:
                await ws.close()
        except Exception:
            pass
        finally:
            if session is not None:
                try:
                    await session.close()
                except Exception:
                    pass
        self._fail_pending(CDPError("connection closed"))

    def on_event(self, fn):
        self._event_handlers.append(fn)

    def _fail_pending(self, exc):
        for fut in self._pending.values():
            if not fut.done():
                fut.set_exception(exc)
        self._pending.clear()

    async def _read(self):
        ws = self._ws
        try:
            async for msg in ws:
                if msg.type != WSMsgType.TEXT:
                    continue
                data = json.loads(msg.data)
                if "id" in data:
                    fut = self._pending.pop(data["id"], None)
                    if fut and not fut.done():
                        fut.set_result(data)
                elif "method" in data:
                    for fn in list(self._event_handlers):
                        try:
                            fn(data["method"], data.get("params", {}))
                        except Exception:
                            pass
        except asyncio.CancelledError:
            raise
        except Exception:
            pass
        finally:
            self._fail_pending(CDPError("connection lost"))
            # Always detach & release resources if this reader exits so send()
            # never hangs on a dead connection.
            if self._ws is ws:
                self._ws = None
                session, self._session = self._session, None
                async def _cleanup(w=ws, s=session):
                    try:
                        if w is not None and not w.closed:
                            await w.close()
                    except Exception:
                        pass
                    try:
                        if s is not None:
                            await s.close()
                    except Exception:
                        pass
                try:
                    asyncio.get_running_loop().create_task(_cleanup())
                except RuntimeError:
                    pass

    async def send(self, method, params=None, timeout=10):
        if not self.connected:
            await self.connect()
        self._next_id += 1
        mid = self._next_id
        fut = asyncio.get_running_loop().create_future()
        self._pending[mid] = fut
        try:
            await self._ws.send_json({"id": mid, "method": method, "params": params or {}})
        except Exception as e:
            self._pending.pop(mid, None)
            raise CDPError(f"{method} send failed: {e}") from e
        try:
            data = await asyncio.wait_for(fut, timeout)
        except asyncio.TimeoutError:
            self._pending.pop(mid, None)
            raise CDPError(f"{method} timed out after {timeout}s")
        if "error" in data:
            raise CDPError(f"{method}: {data['error'].get('message', data['error'])}")
        return data.get("result", {})

    async def evaluate(self, expression, timeout=10, await_promise=True, user_gesture=False):
        """
        Evaluate JS and return its value. Raises JSError if it threw.
        user_gesture: run it as if the user had clicked, which also lets the
        page play sound from then on.
        """
        res = await self.send("Runtime.evaluate", {
            "expression": expression,
            "returnByValue": True,
            "awaitPromise": await_promise,
            "userGesture": bool(user_gesture),
        }, timeout=timeout)
        if "exceptionDetails" in res:
            d = res["exceptionDetails"]
            raise JSError((d.get("exception") or {}).get("description") or d.get("text") or "JavaScript error")
        return (res.get("result") or {}).get("value")
