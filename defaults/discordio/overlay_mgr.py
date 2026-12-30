"""
In-game overlay engines.

gamescope composites only ONE external overlay, and Steam's performance
overlay (MangoHud's mangoapp) uses it. So there are two engines:

  gamescope  overlay.py, an external overlay window (smoothest)
  steam      overlay_web.js, drawn inside Steam's own overlay window

During a call the plugin hides the performance overlay (the QAM does
that through Steam, see src/lib/perfOverlay.ts) and puts the user's level
back afterwards, so the gamescope overlay always has the slot. Outside
calls, the Steam layer is used while the performance overlay is showing.
"""

import asyncio
import json
import os
import time
from pathlib import Path

from . import cdp, diag, system

STEAM_LAYER_TABS = ("notificationtoasts",)


class OverlayManager:
    def __init__(self, decky, plugin_dir, runtime_dir, settings, state_url, logger, token=None):
        self.decky = decky
        self.dir = Path(plugin_dir)
        self.runtime = Path(runtime_dir)
        self.settings = settings
        self.state_url = state_url
        self.token = token
        self.log = logger
        self.proc = None
        self._pump_task = None
        self._steam_task = None
        self.last_line = ""
        self.retry_at = 0.0
        self.failures = 0
        self.steam_tabs = set()
        self.status = "starting"
        self.perf = (None, "not checked yet")
        self.call_active = lambda: False  # set by the plugin: ringing or in a call
        self.on_change = None  # called when active engine or hold changes
        self._last_active = None
        self.started_at = 0.0
        self.notice_until = 0.0  # a Discordio notice is on screen until then
        self.hold = False  # performance overlay held off for a call (or a notice)
        self.hold_since = 0.0
        self._wake = None
        self._steam_wake = None
        self._start_lock = None

    def enabled(self, s=None):
        """On, or off but turned on for the call that's ringing / in progress."""
        s = s or self.settings.load()
        if s.get("overlay_enabled", True) or time.time() < self.notice_until:
            return True
        try:
            return bool(s.get("overlay_calls", True) and self.call_active())
        except Exception:
            return False

    def wants_hold(self, s=None):
        """Whether we should temporarily hide Steam's performance overlay (MangoHud).

        Message popups and notices always borrow the screen briefly for their
        duration so they appear in your chosen corner, then restore MangoHud.
        For calls, turning off 'Hide Performance Overlay in Calls' keeps MangoHud
        visible instead of hiding it.
        """
        s = s or self.settings.load()
        if time.time() < self.notice_until:
            return True
        if not s.get("overlay_hide_perf", True):
            return False
        try:
            return bool(self.enabled(s) and self.call_active())
        except Exception:
            return False

    def active_engine(self, s=None):
        s = s or self.settings.load()
        if not self.enabled(s):
            return None
        choice = s.get("overlay_engine", "auto")
        if choice in ("gamescope", "steam"):
            return choice
        visible, _ = self.perf
        if visible is None:  # couldn't tell: the old rule, mangoapp running at all
            visible = system.process_running("mangoapp")
        if self.hold and not visible:
            # The performance overlay is off for the call or notice: gamescope's slot is ours.
            return "gamescope"
        # gamescope shows one external overlay; while the performance
        # overlay has it, draw inside Steam's overlay instead.
        return "steam" if visible else "gamescope"

    # --- hiding the performance overlay during a call
    #
    # Steam shows / hides the performance overlay by rewriting MangoHud's
    # config file, which mangoapp watches. Hiding it the same way (and
    # putting the file back afterwards) works whatever Steam's internal
    # settings API looks like on this build.

    HIDE = "no_display\n"

    def _saved_path(self):
        return self.runtime / "mangohud-saved.conf"

    @staticmethod
    def _write_no_follow(path, text):
        flags = os.O_WRONLY | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0)
        fd = os.open(path, flags)
        try:
            f = os.fdopen(fd, "w", encoding="utf-8")
            fd = -1
            with f:
                f.write(text)
        finally:
            if fd >= 0:
                try:
                    os.close(fd)
                except OSError:
                    pass

    def _hide_perf(self):
        path = system.mangohud_config_path(self.decky)
        if not path:
            return "mangoapp isn't running"
        p = Path(path)
        try:
            current = p.read_text()
        except Exception as e:
            return f"can't read {path}: {e}"
        lines = [l.strip() for l in current.splitlines()]
        if not any(lines) or any(l == "no_display" or l.startswith("no_display=1") for l in lines):
            return "already off"
        self.runtime.mkdir(parents=True, exist_ok=True)
        self._saved_path().write_text(f"{path}\n{current}")
        self._write_no_follow(path, self.HIDE)
        return "hidden"

    def _restore_perf(self):
        saved = self._saved_path()
        if not saved.exists():
            return "nothing to restore"
        try:
            path, _, content = saved.read_text().partition("\n")
            _, uid, home = system.session_user(self.decky)
            p = Path(path)
            if not system._is_safe_mangohud_path(path, uid, home):
                result = "saved path no longer valid"
            # Only if it's still the way we left it: if you (or Steam)
            # changed the performance overlay during the call, that wins.
            elif p.exists() and p.read_text() == self.HIDE:
                self._write_no_follow(path, content)
                result = "restored"
            else:
                result = "changed during the call, left as is"
        except Exception as e:
            result = f"couldn't restore: {e}"
        try:
            saved.unlink()
        except Exception:
            pass
        return result

    def wake(self):
        if self._wake is not None:
            self._wake.set()
        if self._steam_wake is not None:
            self._steam_wake.set()

    def _ensure_lock(self):
        if self._start_lock is None:
            self._start_lock = asyncio.Lock()
        return self._start_lock

    async def show_notice(self, seconds):
        """Make room for a notice: briefly hide MangoHud so overlay.py draws the
        popup in your chosen corner, then restore it. Returns False if gamescope's
        overlay slot isn't available (so the caller falls back to a native Steam toast)."""
        s = self.settings.load()
        self.notice_until = time.time() + seconds
        await self._update_hold(s)
        if self.perf[0] is not False:
            self.perf = await asyncio.to_thread(system.perf_overlay_state, self.decky)
        if self.active_engine(s) != "gamescope":
            self.notice_until = 0.0
            await self._update_hold(s)
            return False
        async with self._ensure_lock():
            if not self.running and time.monotonic() >= self.retry_at:
                try:
                    await self._start()
                except Exception as e:
                    self.log.warning(f"Overlay start for notice failed: {e}")
                    self.notice_until = 0.0
                    await self._update_hold(s)
                    return False
        if not self.running:
            self.notice_until = 0.0
            await self._update_hold(s)
            return False
        self.wake()
        return True

    async def _update_hold(self, s=None):
        hold = self.wants_hold(s)
        if hold == self.hold:
            return
        self.hold = hold
        self.hold_since = time.monotonic()
        try:
            result = self._hide_perf() if hold else self._restore_perf()
            diag.set("perf_hold", diag.OK, f"call or notice {'started' if hold else 'ended'}: performance overlay {result}")
        except Exception as e:
            diag.set("perf_hold", diag.WARN, f"couldn't change the performance overlay: {e}")
        self.perf = await asyncio.to_thread(system.perf_overlay_state, self.decky)
        self.log.info("call or notice %s: %s Steam's performance overlay", "started" if hold else "ended",
                      "hiding" if hold else "restoring")
        if self.on_change:
            try:
                self.on_change()
            except Exception:
                pass
        try:
            await self.decky.emit("perf_hold", {"hold": hold})
        except Exception as e:
            self.log.warning(f"perf_hold event failed: {e}")

    @property
    def running(self):
        return self.proc is not None and self.proc.returncode is None

    async def run(self):
        _, uid, _ = system.session_user(self.decky)
        system.kill_stale(self.runtime / "overlay.pid", str(self.dir / "overlay.py"), {0, uid})
        # A call that was in progress when the plugin stopped: give it back.
        try:
            if self._saved_path().exists():
                self.log.info("performance overlay: %s", self._restore_perf())
        except Exception:
            pass
        self._wake = asyncio.Event()
        self._steam_wake = asyncio.Event()
        self._steam_task = asyncio.get_running_loop().create_task(self._steam_layer())
        try:
            while True:
                try:
                    self.perf = await asyncio.to_thread(system.perf_overlay_state, self.decky)
                    await self._update_hold()
                    active = self.active_engine()
                    if active != self._last_active:
                        self._last_active = active
                        if self.on_change:
                            try:
                                self.on_change()
                            except Exception:
                                pass
                    if active == "gamescope":
                        async with self._ensure_lock():
                            if not self.running and time.monotonic() >= self.retry_at:
                                await self._start()
                    elif self.running:
                        await self.stop()  # frees gamescope's slot, e.g. for the FPS overlay
                    if self.proc is not None and self.proc.returncode is not None:
                        code = self.proc.returncode
                        self.proc = None
                        if code not in (0, -15) and active == "gamescope":
                            self.failures += 1
                            self.retry_at = time.monotonic() + min(60, 3 * self.failures)
                            self.status = f"stopped (exit {code}): {self.last_line[-160:]}"
                    self._report(active)
                except asyncio.CancelledError:
                    raise
                except Exception as e:
                    self.status = f"error: {e}"
                    diag.set("overlay", diag.ERROR, self.status)
                if self._wake is not None:
                    self._wake.clear()
                    try:
                        await asyncio.wait_for(self._wake.wait(), timeout=2)
                    except asyncio.TimeoutError:
                        pass
                else:
                    await asyncio.sleep(2)
        finally:
            if self._steam_task and not self._steam_task.done():
                self._steam_task.cancel()
                try:
                    await self._steam_task
                except (asyncio.CancelledError, Exception):
                    pass

    def _report(self, active):
        if active is None:
            self.status = "off"
            diag.set("overlay", diag.OFF, "turned off")
        elif active == "steam":
            self.status = (f"running in Steam's overlay ({len(self.steam_tabs)} window)" if self.steam_tabs
                           else "waiting for Steam's overlay window")
            diag.set("overlay", diag.OK if self.steam_tabs else diag.PENDING, f"Steam layer: {self.status}")
        elif self.running:
            if time.monotonic() - self.started_at > 10:
                self.failures = 0  # only once it has stayed up, or a crash loop never backs off
            diag.set("overlay", diag.OK, f"gamescope engine: {self.status}")
        else:
            diag.set("overlay", diag.ERROR if self.failures else diag.PENDING, f"gamescope engine: {self.status}")

    async def _start(self):
        self.runtime.mkdir(parents=True, exist_ok=True)
        cache_dir = self.runtime / "avatars"
        cache_dir.mkdir(parents=True, exist_ok=True)
        system.chown_to_user(self.runtime, self.decky)
        system.chown_to_user(cache_dir, self.decky)
        env = {
            **system.user_env(self.decky),
            **system.steam_display(self.decky),
            "DISCORDIO_CACHE": str(cache_dir),
            "DISCORDIO_OVERLAY_URL": self.state_url,
            "PYTHONUNBUFFERED": "1",
        }
        if self.token:
            env["DISCORDIO_OVERLAY_TOKEN"] = self.token
        # gamescope's overlay slot is an X11 window property; GTK must not pick
        # Wayland even when the session exports WAYLAND_DISPLAY.
        env["GDK_BACKEND"] = "x11"
        env.pop("WAYLAND_DISPLAY", None)
        self.started_at = time.monotonic()
        self.proc = await asyncio.create_subprocess_exec(
            system.python(), str(self.dir / "overlay.py"), env=env,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
            **system.subprocess_user_kwargs(self.decky),
        )
        (self.runtime / "overlay.pid").write_text(str(self.proc.pid))
        self.status = f"running on {env['DISPLAY']}"
        self.log.info(f"Overlay started on DISPLAY={env['DISPLAY']}")

        async def pump(proc):
            try:
                async for raw in proc.stdout:
                    line = raw.decode("utf-8", "replace").rstrip()
                    if line:
                        self.last_line = line
                        diag.log_external("[overlay]", line)
            except asyncio.CancelledError:
                raise
            except Exception:
                pass

        self._pump_task = asyncio.get_running_loop().create_task(pump(self.proc))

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

    def _web_script(self):
        raw = (self.dir / "overlay_web.js").read_text()
        cfg = json.dumps({"stateUrl": self.state_url, "token": self.token or ""})
        return f"window.__DISCORDIO_OVERLAY_CFG = {cfg};\n{raw}"

    async def _steam_layer(self):
        script = None
        stop = "window.__discordioOverlayStop ? window.__discordioOverlayStop() : 'not running'"
        while True:
            try:
                want = self.active_engine() == "steam"
                if want or self.steam_tabs:
                    if script is None:
                        script = self._web_script()
                    injected = set()
                    remaining = set(self.steam_tabs)
                    for info in await cdp.list_targets():
                        if not info.get("title", "").lower().startswith(STEAM_LAYER_TABS):
                            continue
                        t = cdp.Target(info)
                        try:
                            await t.connect()
                            if want:
                                await t.evaluate(script, timeout=5)
                                injected.add(t.title)
                            elif t.title in remaining:
                                await t.evaluate(stop, timeout=5)
                                remaining.discard(t.title)
                        except Exception as e:
                            self.log.warning(f"Steam-layer overlay on {t.title}: {e}")
                        finally:
                            await t.close()
                    self.steam_tabs = injected if want else remaining
            except asyncio.CancelledError:
                raise
            except Exception:
                pass
            if self._steam_wake is not None:
                self._steam_wake.clear()
                try:
                    await asyncio.wait_for(self._steam_wake.wait(), timeout=3)
                except asyncio.TimeoutError:
                    pass
            else:
                await asyncio.sleep(3)

    def info(self):
        s = self.settings.load()
        return {"enabled": s.get("overlay_enabled", True), "position": s.get("overlay_position", "top-left"),
                "engine": s.get("overlay_engine", "auto"), "active": self.active_engine(s), "status": self.status,
                "perf_overlay": self.perf[1], "calls": s.get("overlay_calls", True),
                "size": s.get("overlay_size", "normal"), "opacity": s.get("overlay_opacity", 100),
                "speakers_only": bool(s.get("overlay_speakers_only", False)),
                "compact": bool(s.get("overlay_compact", False)), "hold": self.hold,
                "hide_perf": bool(s.get("overlay_hide_perf", True))}
