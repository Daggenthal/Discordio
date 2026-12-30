"""Starts, supervises and talks to the capture helper (capture.py)."""

import asyncio
import base64
import time
from pathlib import Path

from aiohttp import ClientSession, ClientTimeout  # type: ignore

from . import diag, system


def gst_env(libs, bundled, cache_dir):
    """Same isolation as capture.py's gst_env (kept in sync; capture.py can't be imported here)."""
    import os
    env = {"GST_REGISTRY_1_0": os.path.join(cache_dir, f"gst-registry-{libs}.bin")}
    if libs == "bundled" and os.path.isdir(bundled):
        plugins = os.path.join(bundled, "gstreamer-1.0")
        env.update(LD_LIBRARY_PATH=bundled, GI_TYPELIB_PATH=os.path.join(bundled, "girepository-1.0"),
                   GST_PLUGIN_SYSTEM_PATH_1_0=plugins, GST_PLUGIN_PATH_1_0="")
        scanner = os.path.join(plugins, "gst-plugin-scanner")
        if os.path.exists(scanner):
            env["GST_PLUGIN_SCANNER_1_0"] = scanner
        else:
            env["GST_REGISTRY_FORK"] = "no"
    return env

EXIT_SWITCH_LIBS = 75


class CaptureManager:
    IDLE_STOP_S = 120  # stop capture.py after 2 minutes with no preview or stream

    def __init__(self, decky, plugin_dir, runtime_dir, settings, logger, token=None):
        self.decky = decky
        self.dir = Path(plugin_dir)
        self.runtime = Path(runtime_dir)
        self.settings = settings
        self.log = logger
        self.token = token
        self.port = None
        self.proc = None
        self._pump_task = None
        self._http = None
        self._intentional_restart = False
        self._wanted = False
        self._active_until = 0.0
        self.lines = []
        self.status = None
        self.restarts = 0
        self.last_exit = None
        self.wake = asyncio.Event()
        self.on_port = None  # async fn(port): tell the Discord page

    @property
    def url(self):
        return f"http://127.0.0.1:{self.port}"

    @property
    def running(self):
        return self.proc is not None and self.proc.returncode is None

    def touch(self, seconds=None):
        """Mark capture as needed and wake the supervisor if it is in standby."""
        self._wanted = True
        self._active_until = max(self._active_until, time.monotonic() + (seconds or self.IDLE_STOP_S))
        self.wake.set()

    async def ensure_running(self, wait_s=8.0):
        """Start capture.py on demand if in standby, and wait until it answers /status."""
        self.touch()
        deadline = time.monotonic() + wait_s
        while time.monotonic() < deadline:
            if self.running and self.status is not None:
                return True
            if self.running:
                await self.refresh()
                if self.status is not None:
                    return True
            await asyncio.sleep(0.2)
        return self.running

    def _headers(self):
        return {"X-Discordio-Token": self.token} if self.token else {}

    def _session(self):
        if self._http is None or self._http.closed:
            self._http = ClientSession()
        return self._http

    def _record(self, line):
        self.lines.append(f"{time.strftime('%H:%M:%S')} {line}")
        del self.lines[:-40]
        diag.log_external("[capture]", line)

    async def start(self):
        self.runtime.mkdir(parents=True, exist_ok=True)
        system.chown_to_user(self.runtime, self.decky)
        bundled = self.dir / "bin"
        s = self.settings.load()
        env = {
            **system.user_env(self.decky),
            "DISCORDIO_CAPTURE_PORT": str(self.port),
            "DISCORDIO_SETTINGS": str(self.settings.file),
            "DISCORDIO_BUNDLED_DIR": str(bundled),
            "PYTHONUNBUFFERED": "1",
        }
        if self.token:
            env["DISCORDIO_CAPTURE_TOKEN"] = self.token
        # Bundled GStreamer by default when this build ships it; the helper
        # switches to SteamOS's own if that's what works (exit code 75).
        libs = "bundled" if bundled.exists() and s.get("capture_libs") != "system" else "system"
        env["DISCORDIO_LIBS"] = libs
        env["DISCORDIO_CACHE_DIR"] = str(self.runtime)
        env.update(gst_env(libs, str(bundled), str(self.runtime)))
        self.proc = await asyncio.create_subprocess_exec(
            system.python(), str(self.dir / "capture.py"), env=env,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
            **system.subprocess_user_kwargs(self.decky),
        )
        (self.runtime / "capture.pid").write_text(str(self.proc.pid))
        self._pump_task = asyncio.get_running_loop().create_task(self._pump(self.proc))
        self.log.info(f"Capture helper started (pid {self.proc.pid}, port {self.port}, {env['DISCORDIO_LIBS']} GStreamer)")

    async def _pump(self, proc):
        try:
            async for raw in proc.stdout:
                line = raw.decode("utf-8", "replace").rstrip()
                if line:
                    self._record(line)
        except asyncio.CancelledError:
            raise
        except Exception:
            pass

    def _is_busy(self):
        st = self.status or {}
        if st.get("probing"):
            return True
        if (st.get("stream") or {}).get("running"):
            return True
        return False

    async def run(self):
        """Supervise the capture helper on demand (standby when idle for zero game impact)."""
        self.runtime.mkdir(parents=True, exist_ok=True)
        system.chown_to_user(self.runtime, self.decky)
        _, uid, _ = system.session_user(self.decky)
        allowed_uids = {0, uid}
        # Leftovers: our own helper from a previous run, or the old Deckcord-era
        # helper (gst_webrtc.py), which held the port in build 16.
        stale = system.kill_stale(self.runtime / "capture.pid", str(self.dir / "capture.py"), allowed_uids)
        for old in ("Discordio/gst_webrtc.py", "Deckcord/gst_webrtc.py"):
            stale = system.kill_stale(self.runtime / "none.pid", old, allowed_uids) or stale
        if stale:
            self.log.info("Stopped a capture helper left over from a previous run")
            await asyncio.sleep(0.5)
        self.port = system.free_port(65124)
        diag.set("capture", diag.OFF, "standby (starts automatically for Go Live or preview)")
        failures = 0
        try:
            while True:
                try:
                    # Standby mode: don't run capture.py or poll until needed.
                    if not self._wanted and not self.running:
                        await self.wake.wait()
                        self.wake.clear()
                        continue

                    # Auto-sleep when idle and not streaming/probing.
                    if self.running and time.monotonic() > self._active_until and not self._is_busy():
                        self.log.info("Capture helper idle, returning to standby")
                        self._wanted = False
                        self._intentional_restart = True
                        await self.stop()
                        self.proc = None
                        self.status = None
                        diag.set("capture", diag.OFF, "standby (starts automatically for Go Live or preview)")
                        continue

                    if self._wanted and not self.running:
                        if self.proc is not None:
                            code = self.proc.returncode
                            self.last_exit = code
                            if code == EXIT_SWITCH_LIBS:
                                self.log.info("Capture helper switching GStreamer libraries")
                                failures = 0
                            elif self._intentional_restart:
                                self._intentional_restart = False
                                failures = 0
                            else:
                                failures += 1
                                last = self.lines[-1] if self.lines else "no output"
                                diag.set("capture", diag.ERROR, f"helper exited ({code}): {last}")
                                await asyncio.sleep(min(30, 2 * failures))
                        self.restarts += 1 if self.proc is not None else 0
                        # Keep the same port: the Discord page was given this
                        # address. The old helper may hold it for a moment.
                        want = self.port
                        for _ in range(15):
                            if system.free_port(want) == want:
                                break
                            await asyncio.sleep(0.2)
                        self.port = system.free_port(want)
                        if self.port != want:
                            self.log.warning(f"Capture port {want} still busy, using {self.port}")
                        if self.on_port:
                            try:
                                await self.on_port(self.port)
                            except Exception as e:
                                self.log.warning(f"Couldn't tell Discord the new capture address: {e}")
                        await self.start()
                        await asyncio.sleep(1.0)
                    if self.running:
                        await self.refresh()
                        if self.status:
                            failures = 0
                            if self._is_busy():
                                self._active_until = max(self._active_until, time.monotonic() + self.IDLE_STOP_S)
                except asyncio.CancelledError:
                    raise
                except Exception as e:
                    diag.set("capture", diag.ERROR, f"manager: {e}")
                try:
                    await asyncio.wait_for(self.wake.wait(), 4)
                    self.wake.clear()
                except asyncio.TimeoutError:
                    pass
        finally:
            if self._http is not None and not self._http.closed:
                await self._http.close()

    async def refresh(self):
        if not self.running:
            return
        try:
            async with self._session().get(f"{self.url}/status", headers=self._headers(),
                                           timeout=ClientTimeout(total=3)) as r:
                self.status = await r.json()
        except Exception as e:
            self.status = None
            diag.set("capture", diag.WARN, f"helper not answering yet ({type(e).__name__})")
            return
        st = self.status
        if st.get("missing_elements"):
            details = st.get("missing_details") or {}
            why = "; ".join(f"{k}: {details.get(k, '?')}" for k in st["missing_elements"][:3])
            diag.set("capture", diag.ERROR, f"{st.get('libs')} GStreamer can't stream ({why})")
        elif not st.get("node"):
            seen = ", ".join(n["name"] for n in st.get("video_nodes") or []) or "none"
            diag.set("capture", diag.WARN, f"gamescope's video feed not found (video nodes: {seen})")
        elif st.get("probing"):
            diag.set("capture", diag.PENDING, st.get("probe_status") or "finding a capture method")
        elif st.get("stream") and st["stream"].get("running"):
            age = st["stream"].get("last_frame_age_s")
            if age is None or age > 5:
                diag.set("capture", diag.WARN, f"streaming but no frames for a while ({st['stream'].get('frames')} total)")
            else:
                diag.set("capture", diag.OK, f"streaming {st['stream'].get('preset')}, {st['stream'].get('frames')} frames")
        elif st.get("last_error"):
            diag.set("capture", diag.WARN, st["last_error"])
        elif st.get("method"):
            feed = st.get("feed") or {}
            state = (f"connected, {feed.get('frames')} frames" if feed.get("running")
                     else "disconnected until the next preview")
            diag.set("capture", diag.OK, f"ready: {st['method']} via {st.get('method_libs')} GStreamer; "
                                          f"game feed {state} ({feed.get('connects', 0)} connects)")
        else:
            diag.set("capture", diag.PENDING, "ready; capture method is found on the first preview")

    def restart(self):
        self._intentional_restart = True
        self.touch()
        if self.running:
            self.proc.terminate()

    def reset_method(self):
        self.settings.update(capture_variant="", capture_source_libs="", capture_libs="bundled")
        self.restart()

    async def preview(self):
        self.touch()
        if not self.running:
            ok = await self.ensure_running(wait_s=6.0)
            if not ok:
                return {"pending": "Starting capture helper..."}
        try:
            async with self._session().get(f"{self.url}/preview", headers=self._headers(),
                                           timeout=ClientTimeout(total=9)) as r:
                body = await r.read()
                if r.status == 202:
                    return {"pending": body.decode("utf-8", "replace")[:300]}
                if r.status != 200:
                    return {"error": body.decode("utf-8", "replace")[:300] or f"HTTP {r.status}"}
                return {"image": "data:image/jpeg;base64," + base64.b64encode(body).decode()}
        except asyncio.TimeoutError:
            return {"error": "the capture helper didn't answer within 9s"}
        except Exception as e:
            return {"error": f"capture helper unreachable: {type(e).__name__}: {e}"}

    async def stop(self):
        if self.running:
            self.proc.terminate()
            try:
                await asyncio.wait_for(self.proc.wait(), 3)
            except asyncio.TimeoutError:
                self.proc.kill()
                try:
                    await asyncio.wait_for(self.proc.wait(), 2)
                except asyncio.TimeoutError:
                    pass
        if self._pump_task and not self._pump_task.done():
            self._pump_task.cancel()
        if self._http is not None and not self._http.closed:
            await self._http.close()
