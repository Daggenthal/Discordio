"""
Discordio capture helper.

A small local server that turns gamescope's screen feed (PipeWire) plus the
game's audio into a WebRTC stream for Discord's Go Live, and serves preview
snapshots of exactly that feed.

  GET  /status    JSON health: node found, method in use, frames flowing, errors
  GET  /preview   one JPEG frame (202 + text while still finding a method)
  WS   /webrtc    stream session: page sends an offer, gets an answer + ICE

Which PipeWire settings deliver frames depends on the PipeWire / GStreamer
versions on the machine, so the helper tries a few methods, each in a child
process that is killed if it hangs, and remembers the first that works.

gamescope has a bug where a PipeWire client disconnecting at the wrong
moment aborts gamescope (and with it the whole Game Mode session), so this
helper keeps ONE long-lived connection (the "tap") that the preview and the
stream share, instead of connecting for every preview frame.

Started by the plugin backend; exits when the backend goes away.
"""

import asyncio
import ctypes
import fcntl
import hmac
import json
import logging
import os
import re
import signal
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import urlparse

import gi

gi.require_version("Gst", "1.0")
from gi.repository import Gst  # noqa: E402

PORT = int(os.environ.get("DISCORDIO_CAPTURE_PORT", "65124"))
CAPTURE_TOKEN = os.environ.get("DISCORDIO_CAPTURE_TOKEN", "")
SETTINGS = os.environ.get("DISCORDIO_SETTINGS", "")
MY_LIBS = os.environ.get("DISCORDIO_LIBS", "system")
TEST_SOURCE = os.environ.get("DISCORDIO_TEST_SRC")
ALLOWED_ORIGINS = {"discord.com", "ptb.discord.com", "canary.discord.com"}
SAFE_GST_TOKEN = re.compile(r"^[A-Za-z0-9._:@/-]+$")
MAX_WS_MESSAGE_BYTES = 1024 * 1024
# How to read gamescope's PipeWire feed:
#   target / path   address the node by object serial or by id
#   +raw            ask for frames in normal memory
#   +va             accept GPU (DMA-BUF) frames and convert them on the GPU's
#                   video engine (VA-API): newer gamescope may only offer these
VARIANTS = ["target+raw", "path+raw", "target+va", "path+va", "target", "path"]
EXIT_SWITCH_LIBS = 75

logging.basicConfig(stream=sys.stdout, level=logging.INFO, format="%(levelname)s %(message)s")
log = logging.getLogger("capture")


def die_with_parent():
    """Exit when the plugin backend exits (no orphan holding the port)."""
    try:
        libc = ctypes.CDLL("libc.so.6", use_errno=True)
        libc.prctl(1, signal.SIGTERM)  # PR_SET_PDEATHSIG
    except Exception:
        pass


# ------------------------------------------------------------------ settings

def load_settings():
    try:
        with open(SETTINGS) as f:
            data = json.load(f)
            return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def save_settings(**changes):
    if not SETTINGS:
        return
    settings_dir = os.path.dirname(SETTINGS) or "."
    lock_path = os.path.join(settings_dir, "settings.lock")
    try:
        with open(lock_path, "a+") as lf:
            fcntl.flock(lf.fileno(), fcntl.LOCK_EX)
            try:
                s = load_settings()
                s.update(changes)
                fd, tmp = tempfile.mkstemp(prefix=".settings-", suffix=".tmp", dir=settings_dir)
                try:
                    with os.fdopen(fd, "w") as f:
                        json.dump(s, f, indent=2)
                    os.replace(tmp, SETTINGS)
                except Exception:
                    try:
                        os.unlink(tmp)
                    except OSError:
                        pass
                    raise
            finally:
                fcntl.flock(lf.fileno(), fcntl.LOCK_UN)
    except Exception as e:
        log.warning(f"could not save settings: {e}")


def _clean_sys_env():
    """Environment without bundled GStreamer/LD_LIBRARY_PATH so system tools (pw-dump, pactl) work cleanly."""
    return {k: v for k, v in os.environ.items()
            if k not in ("LD_LIBRARY_PATH", "GST_PLUGIN_PATH", "GST_PLUGIN_PATH_1_0",
                         "GST_PLUGIN_SYSTEM_PATH", "GST_PLUGIN_SYSTEM_PATH_1_0", "GI_TYPELIB_PATH")}


# ------------------------------------------------------------------ sources

_node_cache = (0.0, None, [])


def find_node(max_age=5):
    """gamescope's PipeWire video node, plus every video node seen."""
    global _node_cache
    if time.monotonic() - _node_cache[0] < max_age:
        return _node_cache[1], _node_cache[2]
    env = _clean_sys_env()
    nodes = []
    try:
        out = subprocess.run(["pw-dump"], capture_output=True, text=True, timeout=5, env=env).stdout
        for o in json.loads(out or "[]"):
            if o.get("type") != "PipeWire:Interface:Node":
                continue
            p = (o.get("info") or {}).get("props") or {}
            cls = p.get("media.class", "")
            if "Video" in cls:
                nodes.append({"id": o.get("id"), "serial": p.get("object.serial"),
                              "name": p.get("node.name") or "", "desc": p.get("node.description") or "", "class": cls})
    except Exception as e:
        log.warning(f"pw-dump failed: {e}")
    pick = next((n for n in nodes if "gamescope" in (n["name"] + n["desc"]).lower()), None)
    if pick is None:
        pick = next((n for n in nodes if n["class"] in ("Video/Source", "Stream/Output/Video")), None)
    _node_cache = (time.monotonic(), pick, nodes)
    return pick, nodes


def build_source(variant, node):
    if variant == "test":
        return TEST_SOURCE
    if variant not in VARIANTS:
        raise RuntimeError(f"unknown capture variant: {variant}")
    el = Gst.ElementFactory.make("pipewiresrc", None)
    if el is None:
        raise RuntimeError("GStreamer's pipewiresrc element is missing")
    has = lambda prop: el.find_property(prop) is not None
    src = "pipewiresrc do-timestamp=true"
    if has("keepalive-time"):
        src += " keepalive-time=1000"
    if has("always-copy"):
        src += " always-copy=true"
    if node:
        target = node.get("serial") or node.get("name")
        target_str = str(target) if target is not None else ""
        node_id = node.get("id")
        if variant.startswith("target") and has("target-object") and target_str and SAFE_GST_TOKEN.match(target_str):
            src += f' target-object="{target_str}"'
        elif node_id is not None and str(node_id).isdigit():
            src += f" path={int(node_id)}"
    if variant.endswith("+raw"):
        src += " ! video/x-raw"  # frames in normal memory, not GPU buffers
    elif variant.endswith("+va"):
        if Gst.ElementFactory.find("vapostproc") is None:
            raise RuntimeError("this GStreamer has no VA-API (vapostproc)")
        src += " ! video/x-raw(memory:DMABuf) ! vapostproc ! video/x-raw"
    return src


def source_settings():
    """(variant, libs) of the capture method that works, from the saved settings."""
    s = load_settings()
    return s.get("capture_variant") or VARIANTS[0], s.get("capture_source_libs") or MY_LIBS


def current_variant():
    if TEST_SOURCE:
        return "test"
    return source_settings()[0]


GAME_SINK_NAME = "discordio_game_audio"
AUDIO_EXCLUDE_TOKENS = (
    "steamwebhelper", "chromium", "discord", "webrtc", "discordio",
    "pulseaudio", "pipewire", "gst-launch", "python",
)


def should_route_audio_node(props):
    """True if a PipeWire audio output stream belongs to a game/app (not Discord/browser voice)."""
    if not isinstance(props, dict):
        return False
    if props.get("media.class") != "Stream/Output/Audio":
        return False
    haystack = " ".join(
        str(props.get(k) or "")
        for k in ("node.name", "application.name", "application.process.binary", "media.name")
    ).lower()
    if not haystack.strip():
        return False
    return not any(tok in haystack for tok in AUDIO_EXCLUDE_TOKENS)


def cleanup_stale_game_sink():
    """Remove any leftover discordio_game_audio virtual sink from a previous crash."""
    env = _clean_sys_env()
    try:
        r = subprocess.run(["pactl", "list", "short", "modules"], capture_output=True, text=True, timeout=3, env=env)
        if r.returncode != 0:
            return
        for line in r.stdout.splitlines():
            if f"sink_name={GAME_SINK_NAME}" in line:
                mod_id = line.split()[0]
                if mod_id.isdigit():
                    subprocess.run(["pactl", "unload-module", mod_id], capture_output=True, timeout=3, env=env)
    except Exception:
        pass


def setup_game_audio_sink():
    """Create a temporary PipeWire null sink for echo-free game audio capture."""
    env = _clean_sys_env()
    try:
        cleanup_stale_game_sink()
        r = subprocess.run(
            ["pactl", "load-module", "module-null-sink",
             f"sink_name={GAME_SINK_NAME}",
             "sink_properties=device.description=DiscordioGameAudio"],
            capture_output=True, text=True, timeout=3, env=env,
        )
        mod_id = r.stdout.strip()
        if r.returncode == 0 and mod_id.isdigit():
            return mod_id, GAME_SINK_NAME
    except Exception as e:
        log.warning(f"could not create game-only audio sink: {e}")
    return None, None


def teardown_game_audio_sink(mod_id):
    if not mod_id:
        return
    env = _clean_sys_env()
    try:
        subprocess.run(["pactl", "unload-module", str(mod_id)], capture_output=True, timeout=3, env=env)
    except Exception:
        pass


def link_game_audio_nodes(sink_name=GAME_SINK_NAME):
    """Link game audio output streams in parallel to our capture sink (leaving speakers untouched)."""
    env = _clean_sys_env()
    try:
        out = subprocess.run(["pw-dump"], capture_output=True, text=True, timeout=4, env=env).stdout
        objs = json.loads(out or "[]")
    except Exception:
        return 0

    sink_id = None
    game_node_ids = set()
    for o in objs:
        if o.get("type") != "PipeWire:Interface:Node":
            continue
        p = (o.get("info") or {}).get("props") or {}
        if p.get("node.name") == sink_name:
            sink_id = o.get("id")
        elif should_route_audio_node(p):
            game_node_ids.add(o.get("id"))

    if sink_id is None or not game_node_ids:
        return 0

    sink_fl = None
    sink_fr = None
    game_ports = []
    existing_links = set()

    for o in objs:
        otype = o.get("type")
        info = o.get("info") or {}
        if otype == "PipeWire:Interface:Link":
            op = info.get("output-port-id")
            ip = info.get("input-port-id")
            if op is not None and ip is not None:
                existing_links.add((op, ip))
        elif otype == "PipeWire:Interface:Port":
            p = info.get("props") or {}
            nid = p.get("node.id")
            direction = info.get("direction") or p.get("port.direction")
            ch = str(p.get("audio.channel") or p.get("port.name") or "").upper()
            if nid == sink_id and direction in ("input", "in"):
                if "FL" in ch or sink_fl is None:
                    if "FR" not in ch:
                        sink_fl = o.get("id")
                if "FR" in ch or (sink_fr is None and o.get("id") != sink_fl):
                    if "FL" not in ch:
                        sink_fr = o.get("id")
            elif nid in game_node_ids and direction in ("output", "out"):
                game_ports.append((o.get("id"), ch))

    if sink_fl is None and sink_fr is None:
        return 0
    if sink_fr is None:
        sink_fr = sink_fl
    if sink_fl is None:
        sink_fl = sink_fr

    linked = 0
    for pid, ch in game_ports:
        if pid is None:
            continue
        targets = []
        if "MONO" in ch or ch in ("FC", "OUTPUT_MONO"):
            targets = [sink_fl, sink_fr]
        elif "FR" in ch or ch.endswith("_1") or ch.endswith("_R"):
            targets = [sink_fr]
        elif "FL" in ch or ch.endswith("_0") or ch.endswith("_L"):
            targets = [sink_fl]
        else:
            continue
        for tid in dict.fromkeys(targets):
            if (pid, tid) in existing_links:
                continue
            try:
                r = subprocess.run(["pw-link", str(pid), str(tid)], capture_output=True, timeout=2, env=env)
                if r.returncode == 0:
                    existing_links.add((pid, tid))
                    linked += 1
            except Exception:
                pass
    return linked


def audio_source():
    """
    The default output's monitor, i.e. what the game sounds like. If the
    sound server isn't reachable, stream silence instead of failing the whole
    stream (video still works).
    """
    if os.environ.get("DISCORDIO_TEST_AUDIO"):
        return os.environ["DISCORDIO_TEST_AUDIO"]
    env = _clean_sys_env()
    try:
        if subprocess.run(["pactl", "info"], capture_output=True, timeout=3, env=env).returncode == 0:
            sink = subprocess.run(["pactl", "get-default-sink"], capture_output=True, text=True, timeout=3, env=env).stdout.strip()
            if sink and SAFE_GST_TOKEN.match(sink):
                return f'pulsesrc device="{sink}.monitor"'
            return 'pulsesrc device="@DEFAULT_MONITOR@"'
    except Exception:
        pass
    log.warning("sound server not reachable: streaming without game audio")
    return "audiotestsrc is-live=true wave=silence"


# Which plugin file provides each element, to explain why one is missing.
PLUGIN_FILES = {
    "webrtcbin": "libgstwebrtc.so", "pipewiresrc": "libgstpipewire.so", "vp8enc": "libgstvpx.so",
    "rtpvp8pay": "libgstrtp.so", "rtpopuspay": "libgstrtp.so", "opusenc": "libgstopus.so",
    "pulsesrc": "libgstpulseaudio.so", "jpegenc": "libgstjpeg.so", "videorate": "libgstvideorate.so",
    "videoconvert": "libgstvideoconvertscale.so", "videoscale": "libgstvideoconvertscale.so",
    "audioconvert": "libgstaudioconvert.so", "audioresample": "libgstaudioresample.so",
}


def unresolved_libs(path):
    """Every shared library `path` needs that can't be found, not just the first."""
    try:
        r = subprocess.run(["ldd", path], capture_output=True, text=True, timeout=10)
        return sorted({l.split("=>")[0].strip() for l in r.stdout.splitlines() if "not found" in l})
    except Exception:
        return []


def explain_missing(names):
    """For each missing element: the plugin file, and the error loading it."""
    dirs = [d for d in (os.environ.get("GST_PLUGIN_SYSTEM_PATH_1_0", "") + ":" +
                        os.environ.get("GST_PLUGIN_PATH_1_0", "")).split(":") if d]
    if not dirs:
        dirs = ["/usr/lib/gstreamer-1.0", "/usr/lib64/gstreamer-1.0", "/usr/lib/x86_64-linux-gnu/gstreamer-1.0"]
    out = {}
    for name in names:
        fname = PLUGIN_FILES.get(name)
        if not fname:
            out[name] = "unknown plugin"
            continue
        path = next((os.path.join(d, fname) for d in dirs if os.path.exists(os.path.join(d, fname))), None)
        if path is None and name in ("videoconvert", "videoscale"):
            alt = "libgstvideoconvert.so" if name == "videoconvert" else "libgstvideoscale.so"
            path = next((os.path.join(d, alt) for d in dirs if os.path.exists(os.path.join(d, alt))), None)
        if path is None:
            out[name] = f"{fname} isn't installed (looked in {', '.join(dirs)})"
            continue
        try:
            # Loading it directly also repairs a stale plugin cache for this run.
            Gst.Registry.get().add_plugin(Gst.Plugin.load_file(path))
            out[name] = f"{fname} loaded directly (the plugin cache was stale)"
        except Exception as e:
            out[name] = f"{fname} won't load: {getattr(e, 'message', e)}"
            gone = unresolved_libs(path)
            if gone:
                out[name] += f" (all missing libraries: {', '.join(gone)})"
    return out


def available_hw_encoders():
    """Hardware video encoders present in this GStreamer environment, fastest first."""
    found = []
    has_h264_pay = Gst.ElementFactory.find("rtph264pay") is not None and Gst.ElementFactory.find("h264parse") is not None
    if Gst.ElementFactory.find("vavp8enc") is not None:
        found.append("vavp8enc")
    if Gst.ElementFactory.find("vaapivp8enc") is not None:
        found.append("vaapivp8enc")
    if has_h264_pay:
        for name in ("vah264enc", "vah264lpenc", "vaapih264enc"):
            if Gst.ElementFactory.find(name) is not None:
                found.append(name)
        if Gst.ElementFactory.find("vulkanh264enc") is not None and Gst.ElementFactory.find("vulkanupload") is not None:
            found.append("vulkanh264enc")
    return found


def video_encoder_candidates(video_pts, bitrate, fps, mode="auto"):
    """
    Ordered list of (encoder_name, pipeline_fragment) candidates for Go Live.
    Prefers GPU hardware encoders (VA-API VP8/H.264, Vulkan H.264 on AMD RADV)
    to avoid stealing CPU cores from the running game, falling back to vp8enc.
    When mode == "cpu", skips hardware encoders and uses vp8enc directly.
    """
    kbps = max(500, int(bitrate // 1000))
    keyint = max(15, int(fps * 2))
    out = []
    vp8_pt = video_pts.get("VP8")
    h264_pt = video_pts.get("H264")
    has_h264_pay = Gst.ElementFactory.find("rtph264pay") is not None and Gst.ElementFactory.find("h264parse") is not None

    if mode != "cpu":
        if vp8_pt is not None:
            if Gst.ElementFactory.find("vavp8enc") is not None:
                out.append((
                    "vavp8enc",
                    f"videoconvert ! video/x-raw,format=NV12 ! vavp8enc rate-control=cbr bitrate={kbps} key-int-max={keyint} ! "
                    f"rtpvp8pay picture-id-mode=15-bit ! queue ! application/x-rtp,media=video,encoding-name=VP8,payload={vp8_pt} ! send."
                ))
            if Gst.ElementFactory.find("vaapivp8enc") is not None:
                out.append((
                    "vaapivp8enc",
                    f"videoconvert ! video/x-raw,format=NV12 ! vaapivp8enc rate-control=cbr bitrate={kbps} keyframe-period={keyint} ! "
                    f"rtpvp8pay picture-id-mode=15-bit ! queue ! application/x-rtp,media=video,encoding-name=VP8,payload={vp8_pt} ! send."
                ))

        if h264_pt is not None and has_h264_pay:
            for name in ("vah264enc", "vah264lpenc"):
                if Gst.ElementFactory.find(name) is not None:
                    out.append((
                        name,
                        f"videoconvert ! video/x-raw,format=NV12 ! {name} rate-control=cbr bitrate={kbps} key-int-max={keyint} b-frames=0 ! "
                        f"video/x-h264,profile=constrained-baseline ! h264parse ! "
                        f"rtph264pay config-interval=-1 aggregate-mode=zero-latency ! queue ! "
                        f"application/x-rtp,media=video,encoding-name=H264,payload={h264_pt} ! send."
                    ))
            if Gst.ElementFactory.find("vaapih264enc") is not None:
                out.append((
                    "vaapih264enc",
                    f"videoconvert ! video/x-raw,format=NV12 ! vaapih264enc rate-control=cbr bitrate={kbps} keyframe-period={keyint} max-bframes=0 ! "
                    f"video/x-h264,profile=constrained-baseline ! h264parse ! "
                    f"rtph264pay config-interval=-1 aggregate-mode=zero-latency ! queue ! "
                    f"application/x-rtp,media=video,encoding-name=H264,payload={h264_pt} ! send."
                ))
            if Gst.ElementFactory.find("vulkanh264enc") is not None and Gst.ElementFactory.find("vulkanupload") is not None:
                out.append((
                    "vulkanh264enc",
                    f"videoconvert ! video/x-raw,format=NV12 ! vulkanupload ! "
                    f"vulkanh264enc rate-control=cbr bitrate={kbps} idr-period={keyint} b-frames=0 ! "
                    f"video/x-h264,profile=constrained-baseline ! h264parse ! "
                    f"rtph264pay config-interval=-1 aggregate-mode=zero-latency ! queue ! "
                    f"application/x-rtp,media=video,encoding-name=H264,payload={h264_pt} ! send."
                ))

    if vp8_pt is not None:
        threads = max(2, min(8, (os.cpu_count() or 4) // 2))
        out.append((
            "vp8enc",
            f"vp8enc deadline=1 cpu-used=8 threads={threads} "
            f"end-usage=cbr target-bitrate={bitrate} keyframe-max-dist={keyint} error-resilient=partitions lag-in-frames=0 ! "
            f"rtpvp8pay picture-id-mode=15-bit ! queue ! application/x-rtp,media=video,encoding-name=VP8,payload={vp8_pt} ! send."
        ))
    return out


def missing_elements():
    need = ["pipewiresrc", "videoconvert", "videoscale", "videorate", "vp8enc", "rtpvp8pay",
            "pulsesrc", "audioconvert", "audioresample", "opusenc", "rtpopuspay", "webrtcbin", "jpegenc"]
    return [n for n in need if Gst.ElementFactory.find(n) is None]


# ------------------------------------------------------------------ preview

GST_ENV_KEYS = ("LD_LIBRARY_PATH", "GI_TYPELIB_PATH", "GST_PLUGIN_PATH", "GST_PLUGIN_PATH_1_0",
                "GST_PLUGIN_SYSTEM_PATH", "GST_PLUGIN_SYSTEM_PATH_1_0", "GST_REGISTRY", "GST_REGISTRY_1_0",
                "GST_PLUGIN_SCANNER", "GST_PLUGIN_SCANNER_1_0", "GST_REGISTRY_FORK")


def gst_env(libs, bundled, cache_dir):
    """
    Environment for one GStreamer set, fully isolated from the other. Mixing
    them (bundled plugins + the system's plugin cache and scanner) makes
    plugins like webrtcbin fail to load and get skipped from then on.
    """
    env = {}
    cache_dir = cache_dir or tempfile.gettempdir()
    env["GST_REGISTRY_1_0"] = os.path.join(cache_dir, f"gst-registry-{libs}.bin")
    if libs == "bundled" and bundled and os.path.isdir(bundled):
        plugins = os.path.join(bundled, "gstreamer-1.0")
        env["LD_LIBRARY_PATH"] = bundled
        env["GI_TYPELIB_PATH"] = os.path.join(bundled, "girepository-1.0")
        env["GST_PLUGIN_SYSTEM_PATH_1_0"] = plugins  # only the bundled plugins
        env["GST_PLUGIN_PATH_1_0"] = ""
        scanner = os.path.join(plugins, "gst-plugin-scanner")
        if os.path.exists(scanner):
            env["GST_PLUGIN_SCANNER_1_0"] = scanner
        else:
            env["GST_REGISTRY_FORK"] = "no"  # scan in-process with the bundled libs
    return env


def env_for(libs):
    env = {k: v for k, v in os.environ.items() if k not in GST_ENV_KEYS}
    env.update(gst_env(libs, os.environ.get("DISCORDIO_BUNDLED_DIR", ""), os.environ.get("DISCORDIO_CACHE_DIR")))
    env["DISCORDIO_LIBS"] = libs
    return env


def child_grab(variant, node_json, out_path, timeout_s=4):
    """Runs in a child process: write one JPEG frame to out_path."""
    Gst.init(None)
    node = json.loads(node_json or "null")
    pipe = Gst.parse_launch(
        f"{build_source(variant, node)} ! videoconvert ! videoscale add-borders=true ! "
        "video/x-raw,width=640,height=360,pixel-aspect-ratio=1/1 ! "
        "jpegenc quality=80 ! appsink name=sink max-buffers=1 drop=true sync=false"
    )
    pipe.set_state(Gst.State.PLAYING)
    sample = pipe.get_by_name("sink").emit("try-pull-sample", timeout_s * Gst.SECOND)
    if sample is None:
        notes = []
        bus = pipe.get_bus()
        while True:
            msg = bus.pop_filtered(Gst.MessageType.ERROR | Gst.MessageType.WARNING)
            if not msg:
                break
            err, _ = msg.parse_error() if msg.type == Gst.MessageType.ERROR else msg.parse_warning()
            notes.append(err.message)
        print("; ".join(notes) or f"no frame within {timeout_s}s", file=sys.stderr, flush=True)
        quit_after_teardown(pipe, 1)
    buf = sample.get_buffer()
    ok, info = buf.map(Gst.MapFlags.READ)
    if not ok:
        print("failed to map video buffer", file=sys.stderr, flush=True)
        quit_after_teardown(pipe, 1)
    try:
        with open(out_path, "wb") as f:
            f.write(bytes(info.data))
    finally:
        buf.unmap(info)
    quit_after_teardown(pipe, 0)


def quit_after_teardown(pipe, code, limit_s=2.0):
    """
    Disconnect from PipeWire in an orderly way, then exit. A stuck source can
    block set_state(NULL), so give up on it after limit_s.
    """
    threading.Timer(limit_s, lambda: os._exit(code)).start()
    pipe.set_state(Gst.State.NULL)
    os._exit(code)


async def grab(variant, libs, node, timeout_s=7):
    fd, out = tempfile.mkstemp(suffix=".jpg")
    os.close(fd)
    proc = await asyncio.create_subprocess_exec(
        sys.executable, os.path.abspath(__file__), "--grab", variant, json.dumps(node), out,
        env=env_for(libs), stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
    )
    try:
        _, err = await asyncio.wait_for(proc.communicate(), timeout_s)
        if proc.returncode == 0 and os.path.getsize(out) > 0:
            with open(out, "rb") as f:
                return f.read(), None
        lines = [l for l in err.decode("utf-8", "replace").splitlines() if l.strip()]
        return None, lines[-1] if lines else f"exit {proc.returncode}"
    except asyncio.TimeoutError:
        proc.kill()
        try:
            await asyncio.wait_for(proc.wait(), 2)
        except asyncio.TimeoutError:
            pass
        return None, "hung: the source never delivered a frame"
    finally:
        try:
            os.remove(out)
        except OSError:
            pass



# ------------------------------------------------------------------ tap

def frame_size(height):
    """(width, height) of the frames the tap delivers: 16:9, source capped at 1440p."""
    h = height or 1440
    return int(round(h * 16 / 9 / 2) * 2), h


def appsrc_extra():
    el = Gst.ElementFactory.make("appsrc", None)
    if el is not None and el.find_property("leaky-type") is not None:
        return " max-buffers=2 leaky-type=downstream"
    return ""


def detached(buf):
    """Same frame memory, no timestamps (the receiving pipeline stamps its own)."""
    return buf.copy_region(Gst.BufferCopyFlags.MEMORY | Gst.BufferCopyFlags.FLAGS, 0, buf.get_size())


class Tap:
    """
    The single connection to gamescope's feed. A child process (with whichever
    GStreamer's PipeWire plugin works) captures and writes raw I420 frames to
    a pipe; this process keeps the newest one for previews and forwards every
    frame to the running stream, if any.

    Reconnects are kept rare on purpose (see the module docstring): it starts
    on the first preview, stays up while previewing or streaming, and stops
    only after a long idle period.
    """

    IDLE_STOP_S = 90       # no preview requests and no stream for this long
    STALL_S = 10           # no frames for this long: give up and report it
    MIN_RESTART_S = 15     # never reconnect to gamescope more often than this

    def __init__(self, helper):
        self.helper = helper
        self.lock = threading.Lock()
        self.key = None
        self.proc = None
        self.pipe = None
        self.latest = None
        self.frames = 0
        self.last_frame = 0.0
        self.started = 0.0
        self.error = None
        self.connects = 0
        self.last_used = 0.0
        self.tail = []

    @property
    def running(self):
        return self.proc is not None and self.proc.poll() is None

    def info(self):
        return {
            "running": self.running,
            "key": list(self.key) if self.key else None,
            "frames": self.frames,
            "last_frame_age_s": round(time.time() - self.last_frame, 1) if self.last_frame else None,
            "connects": self.connects,
            "error": self.error,
        }

    def wanted_key(self):
        # The feed from gamescope runs at one fixed size and rate; the stream
        # scales to the chosen resolution / frame rate itself. Changing those
        # used to reconnect to gamescope each time, and gamescope stopped
        # delivering frames after a few quick reconnects. Only going above
        # 1080p (needs Nitro) uses a bigger feed.
        height, _, _ = stream_settings(load_settings())
        width, h = (2560, 1440) if (height is None or height > 1080) else (1920, 1080)
        fps = 60
        if TEST_SOURCE:
            return ("test", MY_LIBS, None, width, h, fps)
        node = find_node()[0]
        if not node:
            raise RuntimeError("gamescope's video feed isn't in PipeWire")
        variant, libs = source_settings()
        return (variant, libs, node["id"], width, h, fps)

    def ensure(self, for_stream=False):
        """Make sure the tap runs with the current settings. Returns the key in use."""
        with self.lock:
            self.last_used = time.time()
            key = self.wanted_key()
            if self.running and self.key == key:
                return key
            if self.running and not for_stream and self.helper.session is not None:
                return self.key  # live: the stream's format wins until it ends
            since = time.time() - self.started
            if self.running and not for_stream and since < self.MIN_RESTART_S:
                return self.key  # settings changed: switch over a little later
            if not self.running and self.error and since < self.MIN_RESTART_S and not for_stream:
                raise RuntimeError(self.error)
            self._stop_locked()
            self._start_locked(key)
        if for_stream:
            # Going live: give a fresh connection a moment to deliver its
            # first frame, rather than failing on an old stall.
            deadline = time.time() + 8
            while time.time() < deadline and not self.last_frame and self.running:
                time.sleep(0.1)
            if not self.last_frame:
                raise RuntimeError(self.error or "gamescope's feed sent no frames within 8s (try Re-detect in Diagnostics)")
        return key

    def _start_locked(self, key):
        variant, libs, node_id, width, height, fps = key
        node = None if TEST_SOURCE else (find_node(0)[0] or ({"id": node_id} if node_id is not None else None))
        if not TEST_SOURCE and node is None:
            raise RuntimeError("gamescope's video feed isn't in PipeWire")
        self.error = None
        self.frames = 0
        self.last_frame = 0.0
        self.latest = None
        self.started = time.time()
        self.connects += 1
        log.info(f"connecting to gamescope's feed: {variant} via {libs} GStreamer, {width}x{height}@{fps}")
        proc = subprocess.Popen(
            [sys.executable, os.path.abspath(__file__), "--feed", variant, json.dumps(node),
             str(width), str(height), str(fps)],
            env=env_for(libs), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        threading.Thread(target=self._read_log, args=(proc,), daemon=True).start()
        try:
            parse = "rawvideoparse" if Gst.ElementFactory.find("rawvideoparse") else "videoparse"
            pipe = Gst.parse_launch(
                f"fdsrc fd={proc.stdout.fileno()} blocksize={width * height * 3 // 2} ! "
                f"{parse} format=i420 width={width} height={height} framerate={fps}/1 ! "
                "appsink name=sink emit-signals=true max-buffers=1 drop=true sync=false"
            )
            pipe.get_by_name("sink").connect("new-sample", self._on_sample)
            pipe.set_state(Gst.State.PLAYING)
        except Exception:
            try:
                proc.terminate()
                proc.wait(2)
            except Exception:
                try:
                    proc.kill()
                    proc.wait(1)
                except Exception:
                    pass
            for stream in (proc.stdout, proc.stderr):
                if stream:
                    try:
                        stream.close()
                    except OSError:
                        pass
            raise
        self.proc = proc
        self.pipe = pipe
        self.key = key

    def _on_sample(self, sink):
        sample = sink.emit("pull-sample")
        if sample is None:
            return Gst.FlowReturn.OK
        self.latest = sample
        self.frames += 1
        self.last_frame = time.time()
        session = self.helper.session
        if session is not None:
            session.push(sample.get_buffer())
        return Gst.FlowReturn.OK

    def _read_log(self, proc):
        for raw in proc.stderr:
            line = raw.decode("utf-8", "replace").rstrip()
            if line:
                self.tail = (self.tail + [line])[-5:]
                log.info(f"feed: {line}")

    def stop(self, reason=""):
        with self.lock:
            self._stop_locked(reason)

    def _stop_locked(self, reason=""):
        proc, self.proc = self.proc, None
        pipe, self.pipe = self.pipe, None
        self.latest = None
        if proc is not None:
            if reason:
                log.info(f"disconnecting from gamescope's feed: {reason}")
            try:
                proc.terminate()  # the child closes its PipeWire stream cleanly on SIGTERM
                proc.wait(3)
            except Exception:
                try:
                    proc.kill()
                    proc.wait(2)
                except Exception:
                    pass
        if pipe is not None:
            # Stop the pipeline before closing proc.stdout so fdsrc never reads a reused FD.
            def _teardown(p=pipe, pr=proc):
                try:
                    p.set_state(Gst.State.NULL)
                finally:
                    if pr is not None:
                        for stream in (pr.stdout, pr.stderr):
                            if stream:
                                try:
                                    stream.close()
                                except OSError:
                                    pass
            threading.Thread(target=_teardown, daemon=True).start()
        elif proc is not None:
            for stream in (proc.stdout, proc.stderr):
                if stream:
                    try:
                        stream.close()
                    except OSError:
                        pass

    def check(self):
        """Called every couple of seconds: stop when idle, report a stalled or dead feed."""
        with self.lock:
            now = time.time()
            if self.proc is None:
                return
            if self.proc.poll() is not None:
                self.error = "the capture process stopped: " + (self.tail[-1] if self.tail else f"exit {self.proc.returncode}")
                log.warning(self.error)
                self._stop_locked()
                return
            streaming = self.helper.session is not None
            if not streaming and now - self.last_used > self.IDLE_STOP_S:
                self._stop_locked("not used for a while")
                return
            last = self.last_frame or self.started
            if now - last > self.STALL_S:
                method_desc = f"{self.key[0]} ({self.key[1]} GStreamer)" if self.key else "current method"
                self.error = (f"no frames from gamescope for {self.STALL_S}s with method {method_desc}; "
                              "use Re-detect in Diagnostics if this keeps happening")
                log.warning(self.error)
                self._stop_locked()

    def jpeg(self, timeout_s=3):
        """The newest frame as a small JPEG, or None if there isn't a fresh one."""
        sample = self.latest
        if sample is None or time.time() - self.last_frame > 3:
            return None
        caps = sample.get_caps().to_string()
        pipe = Gst.parse_launch(
            f"appsrc name=src format=time caps=\"{caps}\" ! videoconvert ! videoscale add-borders=true ! "
            "video/x-raw,width=640,height=360,pixel-aspect-ratio=1/1 ! jpegenc quality=80 ! "
            "appsink name=sink max-buffers=1 sync=false"
        )
        try:
            pipe.set_state(Gst.State.PLAYING)
            src = pipe.get_by_name("src")
            src.emit("push-buffer", detached(sample.get_buffer()))
            src.emit("end-of-stream")
            out = pipe.get_by_name("sink").emit("try-pull-sample", timeout_s * Gst.SECOND)
            if out is None:
                return None
            buf = out.get_buffer()
            ok, info = buf.map(Gst.MapFlags.READ)
            if not ok:
                return None
            try:
                return bytes(info.data)
            finally:
                buf.unmap(info)
        finally:
            pipe.set_state(Gst.State.NULL)

# ------------------------------------------------------------------ server

class Helper:
    def __init__(self, loop):
        self.loop = loop
        self.probe_task = None
        self.probe_status = ""
        self.probe_log = []
        self.last_probe_failed = 0.0
        self.last_error = None
        self.last_preview = 0.0
        self.session = None
        self.started = time.time()
        self.tap = Tap(self)

    @staticmethod
    def _http_authorized(request):
        if not CAPTURE_TOKEN:
            return True
        supplied = request.headers.get("X-Discordio-Token") or request.query.get("token") or ""
        return hmac.compare_digest(supplied, CAPTURE_TOKEN)

    @staticmethod
    def _ws_origin_allowed(request):
        origin = request.headers.get("Origin")
        if not origin:
            return True
        try:
            parsed = urlparse(origin)
            return parsed.scheme == "https" and parsed.hostname in ALLOWED_ORIGINS
        except Exception:
            return False

    async def housekeeping(self):
        while True:
            await asyncio.sleep(2)
            try:
                await asyncio.to_thread(self.tap.check)
            except Exception as e:
                log.warning(f"tap check failed: {e}")

    # -- method search

    async def probe(self, node):
        other = "system" if MY_LIBS == "bundled" else "bundled"
        combos = [(v, MY_LIBS) for v in VARIANTS]
        # The other GStreamer only needs to *capture* (pipewiresrc); if it can't
        # stream itself, it feeds frames to this one (see Session.start).
        other_missing = await asyncio.to_thread(check_other_libs, other)
        if other_missing is not None and "pipewiresrc" not in other_missing:
            combos += [(v, other) for v in VARIANTS]
        else:
            log.info(f"not trying {other} GStreamer for capture: " +
                     ("it doesn't load" if other_missing is None else "no pipewiresrc"))
        self.probe_log = []
        await asyncio.to_thread(self.tap.stop, "searching for a capture method")
        for i, (variant, libs) in enumerate(combos, 1):
            if i > 1:
                # Let gamescope settle between test connections (see the module docstring).
                await asyncio.sleep(2)
            self.probe_status = f"Finding a capture method that works here ({i}/{len(combos)}: {variant}, {libs} GStreamer)..."
            jpeg, err = await grab(variant, libs, node)
            line = f"{variant} / {libs}: {'works' if jpeg else err}"
            self.probe_log.append(line)
            (log.info if jpeg else log.warning)(f"capture method {line}")
            if jpeg:
                save_settings(capture_variant=variant, capture_source_libs=libs)
                self.probe_status = ""
                if libs != MY_LIBS:
                    log.info(f"streaming will capture with {libs} GStreamer and encode with {MY_LIBS} GStreamer")
                return
        self.probe_status = ""
        self.last_probe_failed = time.monotonic()
        self.last_error = "no capture method delivered a frame: " + " | ".join(self.probe_log[-3:])
        log.error(self.last_error)

    async def preview(self, request):
        from aiohttp import web  # type: ignore
        h = {"Cache-Control": "no-store"}
        if not self._http_authorized(request):
            return web.Response(status=403, text="forbidden", headers=h)
        if self.probe_task and not self.probe_task.done():
            return web.Response(status=202, text=self.probe_status, headers=h)
        if not TEST_SOURCE:
            node, nodes = await asyncio.to_thread(find_node)
            if not node:
                seen = ", ".join(f"{n['name']} [{n['class']}]" for n in nodes) or "none"
                self.last_error = f"gamescope's video feed isn't in PipeWire (video nodes seen: {seen})"
                return web.Response(status=503, text=self.last_error, headers=h)
            if not load_settings().get("capture_variant"):
                if self.session is not None:
                    return web.Response(status=503, text="stream is already running", headers=h)
                if self.last_probe_failed and time.monotonic() - self.last_probe_failed < 60:
                    return web.Response(status=503, text=self.last_error or "no capture method found (retry in 60s or Re-detect)", headers=h)
                # First run (or Re-detect): find a method once, then remember it.
                self.probe_task = self.loop.create_task(self.probe(node))
                self.probe_status = "Finding a capture method that works here..."
                return web.Response(status=202, text=self.probe_status, headers=h)
        try:
            await asyncio.to_thread(self.tap.ensure)
        except Exception as e:
            self.last_error = str(e)
            return web.Response(status=503, text=self.last_error, headers=h)
        jpeg = await asyncio.to_thread(self.tap.jpeg)
        if jpeg is None:
            if self.tap.error:
                self.last_error = self.tap.error
                return web.Response(status=503, text=self.tap.error, headers=h)
            return web.Response(status=202, text="Connecting to the game's video...", headers=h)
        self.last_preview = time.time()
        self.last_error = None
        return web.Response(body=jpeg, content_type="image/jpeg", headers=h)

    async def status(self, request):
        from aiohttp import web  # type: ignore
        if not self._http_authorized(request):
            return web.Response(status=403, text="forbidden")
        node, nodes = await asyncio.to_thread(find_node)
        missing = missing_elements()
        details = await asyncio.to_thread(explain_missing, missing) if missing else {}
        s = load_settings()
        return web.json_response({
            "pid": os.getpid(),
            "uptime_s": round(time.time() - self.started),
            "libs": MY_LIBS,
            "gstreamer": Gst.version_string(),
            "hw_encoders": available_hw_encoders(),
            "missing_elements": missing,
            "missing_details": details,
            "node": node,
            "video_nodes": nodes,
            "method": s.get("capture_variant") or None,
            "method_libs": s.get("capture_source_libs") or None,
            "probing": bool(self.probe_task and not self.probe_task.done()),
            "probe_status": self.probe_status,
            "probe_log": self.probe_log[-8:],
            "last_preview_age_s": round(time.time() - self.last_preview) if self.last_preview else None,
            "stream": self.session.info() if self.session else None,
            "feed": self.tap.info(),
            "last_error": self.last_error,
        })

    async def webrtc(self, request):
        from aiohttp import web, WSMsgType  # type: ignore
        if not self._ws_origin_allowed(request):
            log.warning("capture: rejected WebSocket from disallowed Origin")
            return web.Response(status=403, text="forbidden origin")
        if not self._http_authorized(request):
            log.warning("capture: rejected WebSocket with invalid token")
            return web.Response(status=403, text="forbidden")
        ws = web.WebSocketResponse(max_msg_size=MAX_WS_MESSAGE_BYTES)
        await ws.prepare(request)
        if self.session:
            self.session.close()
        session = Session(self, ws)
        self.session = session
        try:
            async for msg in ws:
                if msg.type != WSMsgType.TEXT:
                    continue
                try:
                    payload = json.loads(msg.data)
                except json.JSONDecodeError:
                    session.fail("invalid JSON signaling message")
                    continue
                await session.handle(payload)
        finally:
            session.close()
            if self.session is session:
                self.session = None
        return ws


class Session:
    """One Go Live stream: capture pipeline + webrtcbin, answering the page's offer."""

    def __init__(self, helper, ws):
        gi.require_version("GstWebRTC", "1.0")
        gi.require_version("GstSdp", "1.0")
        self.helper, self.ws, self.loop = helper, ws, helper.loop
        self.pipe = None
        self.webrtc = None
        self._closed = False
        self._lock = threading.Lock()
        self.frames = 0
        self.last_frame = 0.0
        self.started = time.time()
        self.preset = ""
        self.encoder = ""
        self.audio_mode = ""
        self._sink_module_id = None
        self.error = None
        self.vsrc = None
        self.format = None

    def info(self):
        return {
            "running": self.pipe is not None,
            "preset": self.preset,
            "encoder": self.encoder,
            "audio_mode": self.audio_mode,
            "frames": self.frames,
            "last_frame_age_s": round(time.time() - self.last_frame, 1) if self.last_frame else None,
            "error": self.error,
        }

    def send(self, payload):
        if not self.ws.closed:
            asyncio.run_coroutine_threadsafe(self.ws.send_json(payload), self.loop)

    def fail(self, message):
        self.error = message
        self.helper.last_error = message
        log.error(f"stream: {message}")
        self.send({"error": message})

    async def handle(self, data):
        from gi.repository import GstSdp, GstWebRTC  # noqa
        if not isinstance(data, dict):
            return
        if "offer" in data:
            offer_sdp = (data.get("offer") or {}).get("sdp")
            if not isinstance(offer_sdp, str):
                return self.fail("offer is missing SDP")
            res, sdp = GstSdp.SDPMessage.new_from_text(offer_sdp)
            if res != GstSdp.SDPResult.OK or sdp is None:
                return self.fail("could not parse WebRTC offer SDP")
            if data.get("constraints"):
                log.info(f"Discord asked for: {data['constraints']}")
            if not self.webrtc:
                try:
                    video_pts, apt = payload_types(sdp)
                    await asyncio.wait_for(asyncio.to_thread(self.start, video_pts, apt), 15)
                except asyncio.TimeoutError:
                    self.close()
                    return self.fail("the capture pipeline didn't start within 15s")
                except Exception as e:
                    self.close()
                    return self.fail(f"couldn't start capture: {e}")
            webrtc = self.webrtc
            if not webrtc or self._closed:
                return
            offer = GstWebRTC.WebRTCSessionDescription.new(GstWebRTC.WebRTCSDPType.OFFER, sdp)
            webrtc.emit("set-remote-description", offer, Gst.Promise.new_with_change_func(self.on_offer_set, None, None))
        elif "ice" in data and self.webrtc and not self._closed:
            ice = data.get("ice") or {}
            if "sdpMLineIndex" in ice and "candidate" in ice:
                self.webrtc.emit("add-ice-candidate", ice["sdpMLineIndex"], ice["candidate"])
        elif "stop" in data:
            await self.ws.close()

    def start(self, video_pts, apt):
        missing = missing_elements()
        if missing:
            raise RuntimeError(
                f"GStreamer is missing required elements ({', '.join(missing)}). "
                "Install the GitHub Release build of Discordio (which bundles GStreamer)."
            )
        s = load_settings()
        height, fps, bitrate = stream_settings(s)
        enc_mode = str(s.get("stream_encoder", "auto"))
        game_audio_only = bool(s.get("stream_game_audio_only", True))
        # Frames come from the shared tap, so going live never opens a second
        # connection to gamescope (and the preview keeps working while live).
        variant, libs, _node, feed_w, feed_h, feed_fps = self.helper.tap.ensure(for_stream=True)
        if self._closed:
            return
        width, fh = frame_size(height) if height else (feed_w, feed_h)
        width, fh = min(width, feed_w), min(fh, feed_h)
        self.format = {"width": width, "height": fh, "fps": fps}
        feed_caps = f"video/x-raw,format=I420,width={feed_w},height={feed_h},framerate={feed_fps}/1,pixel-aspect-ratio=1/1"
        out_caps = f"video/x-raw,format=I420,width={width},height={fh},framerate={fps}/1,pixel-aspect-ratio=1/1"
        if os.environ.get("DISCORDIO_TEST_AUDIO"):
            aud = os.environ["DISCORDIO_TEST_AUDIO"]
            self.audio_mode = "test"
        elif game_audio_only:
            mod_id, sink_name = setup_game_audio_sink()
            if mod_id and sink_name:
                self._sink_module_id = mod_id
                aud = f'pulsesrc device="{sink_name}.monitor"'
                self.audio_mode = "game-only"
                link_game_audio_nodes(sink_name)
            else:
                aud = audio_source()
                self.audio_mode = "silence" if "audiotestsrc" in aud else "system"
        else:
            aud = audio_source()
            self.audio_mode = "silence" if "audiotestsrc" in aud else "system"
        candidates = video_encoder_candidates(video_pts, bitrate, fps, mode=enc_mode)
        if not candidates:
            raise RuntimeError("no compatible video encoder found for Discord's WebRTC offer")

        pipe = None
        webrtc = None
        chosen = None
        last_err = None
        for enc_name, video_branch in candidates:
            desc = (
                f"webrtcbin name=send latency=0 bundle-policy=max-bundle "
                f'appsrc name=vsrc is-live=true do-timestamp=true format=time caps="{feed_caps}"{appsrc_extra()} ! '
                f"identity name=frames silent=true ! "
                f"videoscale add-borders=true ! videorate drop-only=true ! {out_caps} ! "
                f"queue max-size-buffers=2 leaky=downstream ! "
                f"{video_branch} "
                f"{aud} ! audioconvert ! audioresample ! queue ! opusenc ! rtpopuspay ! "
                f"queue ! application/x-rtp,media=audio,encoding-name=OPUS,payload={apt} ! send."
            )
            try:
                cand_pipe = Gst.parse_launch(desc)
                ret = cand_pipe.set_state(Gst.State.PLAYING)
                if ret == Gst.StateChangeReturn.FAILURE:
                    cand_pipe.set_state(Gst.State.NULL)
                    raise RuntimeError(f"{enc_name} failed to enter PLAYING state")
                pipe = cand_pipe
                webrtc = pipe.get_by_name("send")
                chosen = enc_name
                break
            except Exception as e:
                last_err = e
                log.warning(f"encoder {enc_name} unavailable ({e}), trying fallback")
        if pipe is None or webrtc is None:
            raise RuntimeError(f"all video encoders failed (last error: {last_err})")

        self.encoder = chosen or ""
        base_preset = f"{fh}p{fps}" if height else f"source ({fh}p) @{fps}"
        self.preset = f"{base_preset} [{chosen}]"
        if libs != MY_LIBS:
            self.preset += f" (captured by {libs} GStreamer)"
        log.info(f"starting stream {self.preset} ({self.audio_mode} audio) with method {variant}")
        webrtc.connect("on-ice-candidate", lambda _, idx, cand: self.send({"ice": {"candidate": cand, "sdpMLineIndex": idx}}))
        # Count frames reaching the encoder, for diagnostics and the stall warning.
        pipe.get_by_name("frames").get_static_pad("src").add_probe(Gst.PadProbeType.BUFFER, self.on_frame)
        with self._lock:
            if self._closed:
                pipe.set_state(Gst.State.NULL)
                return
            self.pipe = pipe
            self.webrtc = webrtc
            self.vsrc = pipe.get_by_name("vsrc")
        self.loop.call_soon_threadsafe(lambda: self.loop.create_task(self.watch()))

    def push(self, buf):
        """Called from the tap's thread for every captured frame."""
        vsrc = self.vsrc
        if vsrc is not None:
            vsrc.emit("push-buffer", detached(buf))

    def on_frame(self, pad, info):
        self.frames += 1
        self.last_frame = time.time()
        return Gst.PadProbeReturn.OK

    async def watch(self):
        """Report pipeline errors and a stalled feed instead of streaming nothing silently."""
        warned = False
        begin = time.time()
        ticks = 0
        while self.pipe is not None:
            ticks += 1
            if self._sink_module_id and ticks % 2 == 0:
                try:
                    await asyncio.to_thread(link_game_audio_nodes)
                except Exception:
                    pass
            # No GLib main loop here, so poll the bus.
            bus = self.pipe.get_bus()
            while True:
                msg = bus.pop_filtered(Gst.MessageType.ERROR | Gst.MessageType.WARNING)
                if not msg:
                    break
                if msg.type == Gst.MessageType.ERROR:
                    err, _ = msg.parse_error()
                    self.fail(err.message)
                else:
                    w, _ = msg.parse_warning()
                    log.warning(f"stream: {w.message}")
            if time.time() - begin < 6:
                await asyncio.sleep(1)
                continue
            stale = not self.last_frame or time.time() - self.last_frame > 5
            if stale and not warned:
                msg = "no frames from gamescope for 5s" + (f": {self.helper.tap.error}" if self.helper.tap.error else "")
                log.warning(f"stream: {msg}")
                self.helper.last_error = msg
                self.send({"status": {"warning": msg}})
                warned = True
            elif not stale and warned:
                warned = False
            await asyncio.sleep(1)

    def on_offer_set(self, promise, _a, _b):
        promise.wait()
        webrtc = self.webrtc
        if webrtc is None or self._closed:
            return
        webrtc.emit("create-answer", None, Gst.Promise.new_with_change_func(self.on_answer, None, None))

    def on_answer(self, promise, _a, _b):
        promise.wait()
        webrtc = self.webrtc
        if webrtc is None or self._closed:
            return
        reply = promise.get_reply()
        answer = reply.get_value("answer") if reply else None
        if answer is None:
            self.loop.call_soon_threadsafe(self.fail, "couldn't create a WebRTC answer (the capture pipeline failed to start)")
            return
        webrtc.emit("set-local-description", answer, Gst.Promise.new())
        self.send({"sdp": {"type": "answer", "sdp": answer.sdp.as_text()}, "format": self.format})

    def close(self):
        with self._lock:
            self._closed = True
            self.vsrc = None
            pipe, self.pipe = self.pipe, None
            self.webrtc = None
            mod_id, self._sink_module_id = self._sink_module_id, None
        if mod_id:
            self.loop.run_in_executor(None, teardown_game_audio_sink, mod_id)
        if pipe is not None:
            # Teardown off the event loop; a stuck source can block it.
            self.loop.run_in_executor(None, pipe.set_state, Gst.State.NULL)
            log.info(f"stream stopped after {round(time.time() - self.started)}s, {self.frames} frames")


def payload_types(sdp):
    video_pts = {}
    apt = None
    for i in range(sdp.medias_len()):
        media = sdp.get_media(i)
        for j in range(media.formats_len()):
            fmt = media.get_format(j)
            if not fmt or not str(fmt).isdigit():
                continue
            pt = int(fmt)
            caps = media.get_caps_from_media(pt)
            if not caps or caps.get_size() == 0:
                continue
            s = caps.get_structure(0)
            name = s.get_string("encoding-name")
            if name == "VP8" and "VP8" not in video_pts:
                video_pts["VP8"] = pt
            elif name == "H264" and "H264" not in video_pts:
                # Prefer packetization-mode=1 (standard WebRTC H.264) when present.
                pm = s.get_string("packetization-mode")
                if pm in (None, "1"):
                    video_pts["H264"] = pt
            elif name == "OPUS" and apt is None:
                apt = pt
    if not video_pts or apt is None:
        raise RuntimeError(f"Discord's offer has no VP8/H264+Opus (video {video_pts}, audio {apt})")
    return video_pts, apt


def stream_settings(s):
    """(height or None for source, fps, local bitrate) from the plugin settings."""
    heights = {"480": 480, "720": 720, "1080": 1080, "1440": 1440, "2160": 2160, "source": None}
    height = heights.get(str(s.get("stream_resolution", "720")), 720)
    try:
        fps = int(s.get("stream_fps", 30))
    except Exception:
        fps = 30
    if fps not in (5, 10, 15, 24, 30, 45, 60):
        fps = 30
    h = height or 1440
    # Discord re-encodes what it receives, so this local hop can be generous.
    bitrate = int(min(40_000_000, max(3_000_000, (h * 16 / 9) * h * fps * 0.12)))
    return height, fps, bitrate


def check_other_libs(libs):
    """Missing elements with the other GStreamer set, or None if it can't load at all."""
    try:
        r = subprocess.run([sys.executable, os.path.abspath(__file__), "--check"],
                           env=env_for(libs), capture_output=True, text=True, timeout=20)
        return json.loads(r.stdout.strip().splitlines()[-1]) if r.returncode == 0 else None
    except Exception as e:
        log.warning(f"checking {libs} GStreamer failed: {e}")
        return None


def main():
    from aiohttp import web  # type: ignore
    die_with_parent()
    cleanup_stale_game_sink()
    Gst.init(None)
    loop = asyncio.new_event_loop()  # explicit: newer Python won't create one implicitly
    asyncio.set_event_loop(loop)
    helper = Helper(loop)
    loop.create_task(helper.housekeeping())
    app = web.Application()
    app.add_routes([
        web.get("/status", helper.status),
        web.get("/preview", helper.preview),
        web.get("/webrtc", helper.webrtc),
    ])
    missing = missing_elements()
    log.info(f"capture helper {os.getpid()} on 127.0.0.1:{PORT}, {MY_LIBS} {Gst.version_string()}"
             + (f", missing: {', '.join(missing)}" if missing else ""))
    if missing:
        for name, why in explain_missing(missing).items():
            log.warning(f"missing {name}: {why}")
        missing = missing_elements()  # some may have been repaired just now
    if missing and not TEST_SOURCE:
        # The bundled GStreamer may lack parts SteamOS's own has (or the other
        # way around): check the other set and switch if it's complete.
        other = "system" if MY_LIBS == "bundled" else "bundled"
        other_missing = check_other_libs(other)
        if other_missing == []:
            log.info(f"{other} GStreamer has everything ({', '.join(missing)} missing here); switching")
            save_settings(capture_libs=other, capture_variant="", capture_source_libs="")
            os._exit(EXIT_SWITCH_LIBS)
        log.error(f"{other} GStreamer is also incomplete: {', '.join(other_missing or ['unusable'])}")
    node, nodes = find_node()
    if node:
        log.info(f"gamescope feed: node {node['id']} ({node['name']}), method {current_variant()}")
    else:
        log.warning("gamescope's video feed not found yet: " + (", ".join(n["name"] for n in nodes) or "no video nodes"))
    # access_log=None: request lines every 3s buried the useful messages in Diagnostics.
    web.run_app(app, host="127.0.0.1", port=PORT, loop=loop, print=None, handle_signals=True, access_log=None)


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--feed":
        # Child: capture with this process's GStreamer, write raw I420 frames to stdout.
        # Logging must not touch stdout here: it carries the video.
        for h in logging.getLogger().handlers:
            h.setStream(sys.stderr)
        die_with_parent()
        Gst.init(None)
        try:
            _v = sys.argv[2]
            _node = json.loads(sys.argv[3] or "null")
            _w, _h, _fps = int(sys.argv[4]), int(sys.argv[5]), int(sys.argv[6])
            src = TEST_SOURCE if _v == "test" else build_source(_v, _node)
            pipe = Gst.parse_launch(
                f"{src} ! videoconvert ! videoscale add-borders=true ! videorate drop-only=true ! "
                f"video/x-raw,format=I420,width={_w},height={_h},pixel-aspect-ratio=1/1,framerate={_fps}/1 ! "
                f"fdsink fd=1 sync=false")
            stopping = threading.Event()

            def on_term(*_):
                stopping.set()

            signal.signal(signal.SIGTERM, on_term)
            pipe.set_state(Gst.State.PLAYING)
            bus = pipe.get_bus()
            msg = None
            while not stopping.is_set() and msg is None:
                msg = bus.timed_pop_filtered(200 * Gst.MSECOND, Gst.MessageType.ERROR | Gst.MessageType.EOS)
            if stopping.is_set():
                # Disconnect from PipeWire cleanly on the main thread, with a hard timer.
                quit_after_teardown(pipe, 0, limit_s=2.5)
            if msg and msg.type == Gst.MessageType.ERROR:
                print(f"capture error: {msg.parse_error()[0].message}", file=sys.stderr, flush=True)
            quit_after_teardown(pipe, 1, limit_s=2.0)
        except Exception as e:
            print(f"{type(e).__name__}: {e}", file=sys.stderr, flush=True)
        os._exit(1)
    if len(sys.argv) > 1 and sys.argv[1] == "--check":
        Gst.init(None)
        print(json.dumps(missing_elements()), flush=True)
        os._exit(0)
    if len(sys.argv) > 1 and sys.argv[1] == "--grab":
        try:
            child_grab(sys.argv[2], sys.argv[3], sys.argv[4])
        except Exception as e:
            print(f"{type(e).__name__}: {e}", file=sys.stderr, flush=True)
            os._exit(1)
    else:
        main()
