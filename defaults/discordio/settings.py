"""Plugin settings, stored as JSON in Decky's settings directory."""

import fcntl
import json
import os
import tempfile
from pathlib import Path

from . import system

DEFAULTS = {
    "stream_resolution": "720",
    "stream_fps": 30,
    "stream_encoder": "auto",
    "stream_game_audio_only": True,
    "overlay_enabled": True,
    "overlay_position": "top-left",
    "overlay_engine": "auto",
    "overlay_compact": False,
    # Show the overlay while a call rings or you're in one, even when it's off.
    "overlay_calls": True,
    "overlay_hide_perf": True,
    # stable: tested releases only; beta: every build
    "update_channel": "stable",
    "message_popups": True,
    "message_position": "top-left",
    "message_duration": 8,
    "pip_position": "bottom-right",  # stream picture-in-picture in the overlay
    "pip_size": "normal",
    "pip_fps": 30,
    "cameras_hidden": False,
    "popup_dms": True,           # popups for direct messages
    "popup_mentions": True,      # popups for @mentions in servers
    "popup_follow_discord": True,  # respect what's muted in Discord itself
    "muted_guilds": {},          # id -> name: no popups from this server
    "muted_channels": {},        # id -> name: no popups from this channel / DM
    # Chosen automatically by the capture helper; "" means "not found yet".
    "capture_variant": "",
    "capture_libs": "bundled",
}

RESOLUTIONS = {"480", "720", "1080", "1440", "2160", "source"}
FRAME_RATES = {5, 10, 15, 24, 30, 45, 60}
STREAM_ENCODERS = {"auto", "gpu", "cpu"}
OVERLAY_POSITIONS = {"top-left", "top-right", "bottom-left", "bottom-right"}
OVERLAY_ENGINES = {"auto", "gamescope", "steam"}
MESSAGE_DURATIONS = {4, 8, 15, 30}
LEGACY_PRESETS = {
    "720p30": ("720", 30), "720p60": ("720", 60), "1080p30": ("1080", 30),
    "1080p60": ("1080", 60), "1440p60": ("1440", 60), "source": ("source", 60),
}


class Settings:
    def __init__(self, directory, decky=None):
        self.dir = Path(directory)
        self.file = self.dir / "settings.json"
        self.lock_file = self.dir / "settings.lock"
        self.decky = decky
        self._cache_mtime = None
        self._cache_data = None

    def raw(self):
        try:
            data = json.loads(self.file.read_text())
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}

    def _validate(self, raw):
        raw = dict(raw) if isinstance(raw, dict) else {}
        # Migrate the old combined stream presets.
        if "stream_resolution" not in raw and raw.get("stream_quality") in LEGACY_PRESETS:
            raw["stream_resolution"], raw["stream_fps"] = LEGACY_PRESETS[raw["stream_quality"]]
        s = {**DEFAULTS, **raw}
        s.pop("stream_quality", None)
        if str(s["stream_resolution"]) not in RESOLUTIONS:
            s["stream_resolution"] = DEFAULTS["stream_resolution"]
        s["stream_resolution"] = str(s["stream_resolution"])
        try:
            fps = int(s["stream_fps"])
        except (TypeError, ValueError):
            fps = DEFAULTS["stream_fps"]
        s["stream_fps"] = fps if fps in FRAME_RATES else DEFAULTS["stream_fps"]
        try:
            dur = int(s.get("message_duration", DEFAULTS["message_duration"]))
        except (TypeError, ValueError):
            dur = DEFAULTS["message_duration"]
        s["message_duration"] = dur if dur in MESSAGE_DURATIONS else DEFAULTS["message_duration"]
        if s.get("overlay_position") not in OVERLAY_POSITIONS:
            s["overlay_position"] = DEFAULTS["overlay_position"]
        if s.get("message_position") not in OVERLAY_POSITIONS:
            s["message_position"] = DEFAULTS["message_position"]
        if s.get("pip_position") not in OVERLAY_POSITIONS:
            s["pip_position"] = DEFAULTS["pip_position"]
        if s.get("overlay_engine") not in OVERLAY_ENGINES:
            s["overlay_engine"] = DEFAULTS["overlay_engine"]
        if s.get("stream_encoder") not in STREAM_ENCODERS:
            s["stream_encoder"] = DEFAULTS["stream_encoder"]
        s["stream_game_audio_only"] = bool(s.get("stream_game_audio_only", True))
        s["overlay_compact"] = bool(s.get("overlay_compact", False))
        try:
            op = int(s.get("overlay_opacity", 100))
        except (TypeError, ValueError):
            op = 100
        s["overlay_opacity"] = max(30, min(100, op))
        return s

    def load(self):
        try:
            st = os.stat(self.file)
            mtime = (st.st_mtime_ns, st.st_size)
        except OSError:
            mtime = None
        if mtime is not None and mtime == self._cache_mtime and self._cache_data is not None:
            return dict(self._cache_data)
        s = self._validate(self.raw())
        self._cache_mtime = mtime
        self._cache_data = s
        return dict(s)

    def update(self, **changes):
        self.dir.mkdir(parents=True, exist_ok=True)
        if self.decky is not None:
            system.chown_to_user(self.dir, self.decky)
        with open(self.lock_file, "a+") as lf:
            if self.decky is not None:
                system.chown_to_user(self.lock_file, self.decky)
            fcntl.flock(lf.fileno(), fcntl.LOCK_EX)
            try:
                s = self._validate(self.raw())
                s.update(changes)
                fd, tmp_name = tempfile.mkstemp(prefix=".settings-", suffix=".tmp", dir=str(self.dir))
                try:
                    with os.fdopen(fd, "w") as f:
                        f.write(json.dumps(s, indent=2))
                    if self.decky is not None:
                        system.chown_to_user(tmp_name, self.decky)
                    os.replace(tmp_name, self.file)
                except Exception:
                    try:
                        os.unlink(tmp_name)
                    except OSError:
                        pass
                    raise
                self._cache_mtime = None
                self._cache_data = None
                return self._validate(s)
            finally:
                fcntl.flock(lf.fileno(), fcntl.LOCK_UN)
