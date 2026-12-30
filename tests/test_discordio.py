"""Unit tests for Discordio backend security, privacy, settings, and logic."""

import asyncio
import json
import os
import re
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "defaults"))

from discordio import diag, messages, privacy, screenshots, settings, system  # noqa: E402


class TestDiagRedaction(unittest.TestCase):
    def setUp(self):
        diag._private.clear()

    def tearDown(self):
        diag._private.clear()

    def test_non_ascii_and_json_literals_do_not_fail_open(self):
        diag.remember_private("さくら", "true", "false", "null", "state", "Alice")
        payload = {
            "ok": True,
            "state": "ok",
            "detail": "logged in as さくら and alice (id 123456789012345678)",
            "nested": [{"author": "Alice", "flag": False, "empty": None}],
        }
        redacted = diag.redact(payload)
        self.assertIs(redacted["ok"], True)
        self.assertEqual(redacted["state"], "ok")
        self.assertNotIn("さくら", redacted["detail"])
        self.assertNotIn("alice", redacted["detail"].lower())
        self.assertNotIn("123456789012345678", redacted["detail"])
        self.assertIn("<name>", redacted["detail"])
        self.assertIn("<id>", redacted["detail"])
        self.assertEqual(redacted["nested"][0]["author"], "<name>")
        self.assertIs(redacted["nested"][0]["flag"], False)
        self.assertIsNone(redacted["nested"][0]["empty"])

    def test_clear_logs_resets_buffers_and_preserves_status_and_privacy(self):
        diag.remember_private("SecretName")
        diag.set("bridge", diag.OK, "connected")
        diag.error("bridge", "old error")
        diag.log_external("[capture]", "old capture line")
        notified = []
        listener = lambda: notified.append(True)
        diag.on_change(listener)
        try:
            diag.clear_logs()
        finally:
            diag.remove_listener(listener)

        snap = diag.snapshot()
        self.assertEqual(snap["errors"], [])
        self.assertEqual(snap["log_count"], 1)
        lines = diag.log_lines(10)
        self.assertEqual(len(lines), 1)
        self.assertIn("--- Log cleared ---", lines[0])
        self.assertTrue(notified)
        self.assertEqual(diag.get("bridge")["detail"], "connected")
        self.assertEqual(diag.redact_text("hello SecretName"), "hello <name>")


class TestPrivacy(unittest.TestCase):
    def test_non_string_inputs_do_not_raise(self):
        self.assertIsNone(privacy.person(None))
        self.assertEqual(privacy.person(123), 123)
        self.assertEqual(privacy.server(None), None)
        self.assertEqual(privacy.channel_label(42), 42)
        self.assertEqual(privacy.voice_channel_name(None), None)

    def test_anonymizes_voice_accounts_emojis_and_muted_settings(self):
        v = privacy.voice({
            "guild_id": "1",
            "guild_name": "Secret Server",
            "channel_name": "Secret Lounge",
            "me": "10",
            "members": [{"id": "10", "name": "Me"}, {"id": "20", "name": "Bob"}],
        })
        self.assertNotEqual(v["guild_name"], "Secret Server")
        self.assertNotEqual(v["channel_name"], "Secret Lounge")
        self.assertEqual(v["members"][0]["name"], "Me")
        self.assertNotEqual(v["members"][1]["name"], "Bob")

        acc = privacy.accounts({"me": {"name": "RealMe", "handle": "realme"}, "accounts": [{"name": "AltAcc", "handle": "alt"}]})
        self.assertNotEqual(acc["me"]["name"], "RealMe")
        self.assertIsNone(acc["me"]["handle"])
        self.assertNotEqual(acc["accounts"][0]["name"], "AltAcc")
        self.assertIsNone(acc["accounts"][0]["handle"])

        em = privacy.emojis({"servers": [{"id": "1", "name": "Private Guild", "emojis": []}]})
        self.assertNotEqual(em["servers"][0]["name"], "Private Guild")

        ms = privacy.message_settings({"muted_guilds": {"1": "Private Guild"}, "muted_channels": {"2": "Alice"}})
        self.assertNotEqual(ms["muted_guilds"]["1"], "Private Guild")
        self.assertNotEqual(ms["muted_channels"]["2"], "Alice")


class TestSettings(unittest.TestCase):
    def test_handles_corrupt_and_non_dict_json_and_validates(self):
        with tempfile.TemporaryDirectory() as td:
            s = settings.Settings(td)
            s.file.write_text("null")
            loaded = s.load()
            self.assertEqual(loaded["stream_resolution"], "720")
            self.assertEqual(loaded["overlay_engine"], "auto")

            s.update(overlay_engine="invalid", overlay_opacity="999", message_duration="bad")
            loaded = s.load()
            self.assertEqual(loaded["overlay_engine"], "auto")
            self.assertEqual(loaded["overlay_opacity"], 100)
            self.assertEqual(loaded["message_duration"], 8)

            s.update(overlay_engine="steam", overlay_opacity=55)
            loaded = s.load()
            self.assertEqual(loaded["overlay_engine"], "steam")
            self.assertEqual(loaded["overlay_opacity"], 55)

            s.update(stream_encoder="bogus", stream_game_audio_only=False, overlay_compact=True)
            loaded = s.load()
            self.assertEqual(loaded["stream_encoder"], "auto")
            self.assertIs(loaded["stream_game_audio_only"], False)
            self.assertIs(loaded["overlay_compact"], True)

            s.update(stream_encoder="cpu")
            self.assertEqual(s.load()["stream_encoder"], "cpu")


class TestMessages(unittest.TestCase):
    def test_notices_survive_disabled_message_popups_and_mark_read_none(self):
        with tempfile.TemporaryDirectory() as td:
            s = settings.Settings(td)
            s.update(message_popups=False)
            m = messages.Messages(s)
            m.add({"channel_id": "100", "author": {"name": "Alice"}, "text": "hi", "is_dm": True}, popup=True)
            m.notice("Discordio", "Update installed", hint="Discordio", ttl=10)
            m.mark_read(None)
            active = m.active_popups()
            self.assertEqual(len(active), 1)
            self.assertEqual(active[0]["kind"], "notice")
            self.assertEqual(active[0]["text"], "Update installed")

    def test_message_popup_includes_navigation_metadata_and_privacy_anonymizes_it(self):
        with tempfile.TemporaryDirectory() as td:
            s = settings.Settings(td)
            m = messages.Messages(s)
            m.add(
                {
                    "id": "msg-42",
                    "channel_id": "chan-7",
                    "channel_label": "#general · Secret Server",
                    "is_dm": False,
                    "author": {"id": "user-9", "name": "Alice", "avatar": None},
                    "text": "hey @you",
                },
                popup=True,
            )
            m.add(
                {
                    "id": "msg-43",
                    "channel_id": "dm-8",
                    "channel_label": "Bob",
                    "is_dm": True,
                    "author": {"id": "user-10", "name": "Bob", "avatar": "https://cdn.discordapp.com/a.png"},
                    "text": "yo",
                },
                popup=True,
            )
            active = m.active_popups()
            self.assertEqual(len(active), 2)
            self.assertEqual(active[0]["channel_label"], "#general · Secret Server")
            self.assertIs(active[0]["is_dm"], False)
            self.assertIsNone(active[0]["user_id"])
            self.assertEqual(active[1]["channel_label"], "Bob")
            self.assertIs(active[1]["is_dm"], True)
            self.assertEqual(active[1]["user_id"], "user-10")

            anon = privacy.popups([dict(p) for p in active])
            self.assertNotEqual(anon[0]["name"], "Alice")
            self.assertNotEqual(anon[0]["channel_label"], "#general · Secret Server")
            self.assertNotEqual(anon[1]["name"], "Bob")
            self.assertNotEqual(anon[1]["channel_label"], "Bob")


class TestScreenshots(unittest.TestCase):
    def test_rejects_symlinks_and_missing_files_safely(self):
        with tempfile.TemporaryDirectory() as td:
            shots_dir = Path(td) / ".local/share/Steam/userdata/123/760/remote/400/screenshots"
            shots_dir.mkdir(parents=True)
            real_shot = shots_dir / "shot1.jpg"
            real_shot.write_bytes(b"\xff\xd8\xff\xd9")
            secret = Path(td) / "secret.txt"
            secret.write_text("top-secret")
            link_shot = shots_dir / "evil.jpg"
            os.symlink(secret, link_shot)

            sc = screenshots.Screenshots(td)
            res = sc.list()
            self.assertEqual(res["total"], 1)
            sid = res["items"][0]["id"]
            self.assertTrue(sc.data_url(sid).startswith("data:image/jpeg;base64,"))

            # Deleting file after list() must return None, not raise FileNotFoundError
            real_shot.unlink()
            self.assertIsNone(sc.data_url(sid))
            self.assertEqual(sc.base64(sid), (None, None))


class TestSystemSafety(unittest.TestCase):
    def test_mangohud_path_validation(self):
        uid = os.getuid()
        with tempfile.TemporaryDirectory(dir="/tmp") as td:
            good = Path(td) / "mangohud.conf"
            good.write_text("fps\n")
            self.assertTrue(system._is_safe_mangohud_path(str(good), uid, str(Path.home())))

            link = Path(td) / "link.conf"
            os.symlink(good, link)
            self.assertFalse(system._is_safe_mangohud_path(str(link), uid, str(Path.home())))

            self.assertFalse(system._is_safe_mangohud_path("/etc/passwd", uid, str(Path.home())))
            self.assertFalse(system._is_safe_mangohud_path("relative/path", uid, str(Path.home())))


class TestBridgeAndOverlayEngine(unittest.TestCase):
    def test_origin_validation(self):
        from discordio.bridge import _origin_allowed
        self.assertTrue(_origin_allowed(None))
        self.assertTrue(_origin_allowed(""))
        self.assertTrue(_origin_allowed("https://discord.com"))
        self.assertTrue(_origin_allowed("https://canary.discord.com"))
        self.assertFalse(_origin_allowed("http://discord.com"))
        self.assertFalse(_origin_allowed("https://evil.com"))
        self.assertFalse(_origin_allowed("https://discord.com.evil.com"))

    def test_overlay_engine_setting_honored(self):
        from discordio.overlay_mgr import OverlayManager
        with tempfile.TemporaryDirectory() as td:
            s = settings.Settings(td)
            mgr = OverlayManager(SimpleNamespace(), td, td, s, "http://127.0.0.1:65123/overlay", SimpleNamespace())
            mgr.perf = (True, "showing")
            s.update(overlay_enabled=True, overlay_engine="auto")
            self.assertEqual(mgr.active_engine(), "steam")
            s.update(overlay_engine="gamescope")
            self.assertEqual(mgr.active_engine(), "gamescope")
            mgr.perf = (False, "hidden")
            s.update(overlay_engine="steam")
            self.assertEqual(mgr.active_engine(), "steam")
            s.update(overlay_engine="auto")
            self.assertEqual(mgr.active_engine(), "gamescope")

    def test_mangohud_coexistence_when_hide_perf_is_off(self):
        import time
        from discordio.overlay_mgr import OverlayManager
        with tempfile.TemporaryDirectory() as td:
            s = settings.Settings(td)
            mgr = OverlayManager(SimpleNamespace(), td, td, s, "http://127.0.0.1:65123/overlay", SimpleNamespace())
            mgr.perf = (True, "showing")
            mgr.call_active = lambda: True

            # When hide_perf is True, calls hold MangoHud off.
            s.update(overlay_enabled=True, overlay_hide_perf=True)
            self.assertTrue(mgr.wants_hold())

            # When hide_perf is False, calls do NOT hide MangoHud; auto engine selects
            # the Steam layer while MangoHud is visible.
            s.update(overlay_enabled=True, overlay_hide_perf=False, overlay_engine="auto")
            self.assertFalse(mgr.wants_hold())
            mgr.hold = False
            self.assertEqual(mgr.active_engine(), "steam")

            # Even if hold was set earlier, if MangoHud is still visible we don't fight
            # for gamescope's external overlay slot.
            mgr.hold = True
            self.assertEqual(mgr.active_engine(), "steam")

            # Message notices briefly borrow the screen even when hide_perf is False,
            # so popups render in the user's chosen corner then restore MangoHud.
            mgr.notice_until = time.time() + 10
            self.assertTrue(mgr.wants_hold())

    def test_show_notice_falls_back_to_steam_toast_when_mangohud_cannot_hide(self):
        from discordio.overlay_mgr import OverlayManager
        with tempfile.TemporaryDirectory() as td:
            s = settings.Settings(td)
            s.update(overlay_enabled=True, overlay_hide_perf=False, overlay_engine="auto")
            log = SimpleNamespace(info=lambda *a, **k: None, warning=lambda *a, **k: None)
            decky = SimpleNamespace(emit=lambda *a, **k: asyncio.sleep(0))
            mgr = OverlayManager(decky, td, td, s, "http://127.0.0.1:65123/overlay", log)
            # Simulate MangoHud staying visible despite _hide_perf failing.
            orig_perf = system.perf_overlay_state
            orig_hide = mgr._hide_perf
            try:
                system.perf_overlay_state = lambda _d=None: (True, "showing")
                mgr._hide_perf = lambda: "failed"
                ok = asyncio.run(mgr.show_notice(8))
                self.assertFalse(ok)
                self.assertEqual(mgr.notice_until, 0.0)
            finally:
                system.perf_overlay_state = orig_perf
                mgr._hide_perf = orig_hide

    def test_capture_gst_token_regex(self):
        src = (ROOT / "defaults/capture.py").read_text()
        m = re.search(r'SAFE_GST_TOKEN\s*=\s*re\.compile\(r"([^"]+)"\)', src)
        self.assertIsNotNone(m)
        rx = re.compile(m.group(1))
        self.assertTrue(rx.match("alsa_output.pci-0000_04_00.6.analog-stereo"))
        self.assertTrue(rx.match("gamescope:video/0"))
        self.assertFalse(rx.match('evil" ! filesink location=/tmp/x'))
        self.assertFalse(rx.match("has space"))

    def test_updates_build_number(self):
        try:
            from discordio import updates
        except ModuleNotFoundError:
            self.skipTest("aiohttp not installed")
        self.assertEqual(updates.build_number("0.1.0-build.42"), 42)
        self.assertEqual(updates.build_number("v1.0.0-beta.133"), 133)
        self.assertEqual(updates.build_number("v1.0.0"), 0)
        self.assertEqual(updates.build_number("dev"), 0)
        self.assertLess(updates.version_key("0.1.0-build.132"), updates.version_key("v1.0.0-beta.133"))
        self.assertLess(updates.version_key("v1.0.0-beta.133"), updates.version_key("v1.0.0"))
        self.assertLess(updates.version_key("v1.0.0"), updates.version_key("v1.0.1-beta.140"))
        self.assertLess(updates.version_key("v1.0.1-beta.140"), updates.version_key("v1.0.1"))
        self.assertEqual(updates.display_version("1.0.0"), "v1.0.0")
        self.assertEqual(updates.display_version("1.0.0-beta.133"), "v1.0.0-beta.133")
        self.assertEqual(updates.display_version("dev"), "local build")

    def test_overlay_avatar_url_allowlist(self):
        from urllib.parse import urlparse
        src = (ROOT / "defaults/overlay.py").read_text()
        self.assertIn('ALLOWED_AVATAR_HOSTS = ("cdn.discordapp.com", "media.discordapp.net")', src)
        allowed = ("cdn.discordapp.com", "media.discordapp.net")

        def is_safe(url):
            p = urlparse(url)
            host = (p.hostname or "").lower()
            return p.scheme == "https" and (
                host in allowed or host.endswith(".discordapp.com") or host.endswith(".discordapp.net")
            )

        self.assertTrue(is_safe("https://cdn.discordapp.com/avatars/1/abc.png"))
        self.assertTrue(is_safe("https://media.discordapp.net/stickers/1.png"))
        self.assertFalse(is_safe("file:///etc/passwd"))
        self.assertFalse(is_safe("http://127.0.0.1:65123/overlay"))
        self.assertFalse(is_safe("https://evil.com/cdn.discordapp.com/a.png"))

    def test_bridge_ws_auth_and_reload_cancellation(self):
        import logging
        from aiohttp import ClientSession, web
        from discordio.bridge import Bridge, BridgeError

        async def scenario():
            bridge = Bridge(logging.getLogger("test"), token="secret-client", server_token="secret-server")
            app = web.Application()
            app.add_routes([web.get("/bridge", bridge.handle)])
            runner = web.AppRunner(app, access_log=None)
            await runner.setup()
            port = system.free_port()
            await web.TCPSite(runner, "127.0.0.1", port).start()
            try:
                async with ClientSession() as session:
                    # 1. Wrong token rejected with 403
                    async with session.get(f"http://127.0.0.1:{port}/bridge?token=wrong",
                                           headers={"Origin": "https://discord.com"}) as r:
                        self.assertEqual(r.status, 403)
                    # 2. Disallowed origin rejected with 403
                    async with session.get(f"http://127.0.0.1:{port}/bridge?token=secret-client",
                                           headers={"Origin": "https://evil.example"}) as r:
                        self.assertEqual(r.status, 403)
                    # 3. Valid token + origin receives server welcome token and handles request
                    async with session.ws_connect(f"ws://127.0.0.1:{port}/bridge?token=secret-client",
                                                  headers={"Origin": "https://discord.com"}) as ws1:
                        welcome = await ws1.receive_json()
                        self.assertEqual(welcome, {"t": "welcome", "token": "secret-server"})
                        await ws1.send_json({"t": "hello", "version": "test"})
                        await asyncio.sleep(0.05)

                        req_task = asyncio.create_task(bridge.request("ping", timeout=5))
                        req = await ws1.receive_json()
                        self.assertEqual(req["method"], "ping")
                        await ws1.send_json({"t": "res", "id": req["id"], "ok": True, "result": {"pong": True}})
                        self.assertEqual(await req_task, {"pong": True})

                        # 4. Reload on ws2 immediately fails pending requests on ws1
                        hung = asyncio.create_task(bridge.request("slow", timeout=5))
                        await ws1.receive_json()
                        async with session.ws_connect(f"ws://127.0.0.1:{port}/bridge?token=secret-client",
                                                      headers={"Origin": "https://discord.com"}) as ws2:
                            await ws2.receive_json()  # welcome
                            await ws2.send_json({"t": "hello", "version": "test2"})
                            with self.assertRaises(BridgeError):
                                await hung
            finally:
                await runner.cleanup()

        asyncio.run(scenario())

    def test_hardware_encoder_selection_and_fallback(self):
        try:
            import gi
            gi.require_version("Gst", "1.0")
            from gi.repository import Gst
            Gst.init(None)
        except Exception:
            self.skipTest("GStreamer PyGObject not available")
        import importlib.util
        spec = importlib.util.spec_from_file_location("capture_mod", ROOT / "defaults/capture.py")
        cap = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cap)
        cands = cap.video_encoder_candidates({"VP8": 96, "H264": 102}, 4_000_000, 30)
        names = [name for name, _ in cands]
        self.assertTrue(len(names) >= 1)
        self.assertEqual(names[-1], "vp8enc")
        # Software fallback still works when only VP8 is offered
        vp8_only = cap.video_encoder_candidates({"VP8": 96}, 4_000_000, 30)
        self.assertEqual(vp8_only[-1][0], "vp8enc")
        # Explicit CPU mode skips GPU encoders even when H264 is offered
        cpu_only = cap.video_encoder_candidates({"VP8": 96, "H264": 102}, 4_000_000, 30, mode="cpu")
        self.assertEqual([n for n, _ in cpu_only], ["vp8enc"])
        # Game-only audio filter routes games and excludes Discord/Steam browser voices
        self.assertTrue(cap.should_route_audio_node({
            "media.class": "Stream/Output/Audio",
            "application.name": "Cyberpunk 2077",
            "application.process.binary": "wine64-preloader",
        }))
        self.assertFalse(cap.should_route_audio_node({
            "media.class": "Stream/Output/Audio",
            "application.name": "Chromium",
            "application.process.binary": "steamwebhelper",
        }))
        self.assertFalse(cap.should_route_audio_node({
            "media.class": "Stream/Output/Audio",
            "application.name": "Discord Voice",
            "node.name": "WEBRTC VoiceEngine",
        }))
        self.assertFalse(cap.should_route_audio_node({
            "media.class": "Stream/Input/Audio",
            "application.name": "Cyberpunk 2077",
        }))


if __name__ == "__main__":
    unittest.main()
