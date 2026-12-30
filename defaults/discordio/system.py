"""Helpers for processes, users and ports on SteamOS."""

import os
import pwd
import signal
import socket
import stat
from pathlib import Path


def session_user_info(decky):
    """The logged-in Steam user: (name, uid, gid, home)."""
    user = getattr(decky, "DECKY_USER", None) or os.environ.get("DECKY_USER") or "deck"
    try:
        info = pwd.getpwnam(user)
        return user, info.pw_uid, info.pw_gid, info.pw_dir
    except KeyError:
        return user, 1000, 1000, getattr(decky, "DECKY_USER_HOME", "/home/deck")


def session_user(decky):
    """The logged-in Steam user (not necessarily "deck" on a Steam Machine)."""
    user, uid, _, home = session_user_info(decky)
    return user, uid, home


def subprocess_user_kwargs(decky):
    """
    Keyword arguments for asyncio.create_subprocess_exec to drop root
    privileges down to the logged-in Steam session user while keeping their
    supplementary groups (audio, video, render, etc.).
    """
    if os.geteuid() != 0:
        return {}
    user, uid, gid, _ = session_user_info(decky)
    if uid == 0:
        return {}
    try:
        groups = os.getgrouplist(user, gid)
    except Exception:
        groups = [gid]
    return {"user": uid, "group": gid, "extra_groups": groups}


def chown_to_user(path, decky):
    """Ensure a file or directory is owned by the session user when running as root."""
    if os.geteuid() != 0:
        return
    _, uid, gid, _ = session_user_info(decky)
    if uid == 0:
        return
    try:
        os.chown(path, uid, gid)
    except OSError:
        pass


def user_env(decky):
    """Environment to reach the user's PipeWire / PulseAudio / D-Bus."""
    _, uid, home = session_user(decky)
    runtime = f"/run/user/{uid}"
    return {
        "XDG_RUNTIME_DIR": runtime,
        "DBUS_SESSION_BUS_ADDRESS": f"unix:path={runtime}/bus",
        "PULSE_SERVER": f"unix:{runtime}/pulse/native",
        "XDG_DATA_DIRS": f"{home}/.local/share/flatpak/exports/share:/var/lib/flatpak/exports/share:/usr/local/share:/usr/share",
        "HOME": home,
        "PATH": "/usr/bin:/bin",
    }


def steam_display(decky):
    """DISPLAY / XAUTHORITY of the running Steam client (gamescope's X server)."""
    _, uid, _ = session_user(decky)
    for pid in os.listdir("/proc"):
        if not pid.isdigit():
            continue
        try:
            if os.stat(f"/proc/{pid}").st_uid != uid:
                continue
            with open(f"/proc/{pid}/comm") as f:
                if f.read().strip() not in ("steam", "steamwebhelper"):
                    continue
            with open(f"/proc/{pid}/environ", "rb") as f:
                env = dict(kv.split(b"=", 1) for kv in f.read().split(b"\0") if b"=" in kv)
            if b"DISPLAY" in env:
                out = {"DISPLAY": env[b"DISPLAY"].decode("utf-8", "replace")}
                if b"XAUTHORITY" in env:
                    out["XAUTHORITY"] = env[b"XAUTHORITY"].decode("utf-8", "replace")
                return out
        except Exception:
            continue
    return {"DISPLAY": ":0"}


def _is_safe_mangohud_path(path, uid, home):
    """
    Validate that MANGOHUD_CONFIGFILE points to an actual non-symlink file
    owned by the session user in an expected directory, so an unprivileged
    process can't trick the root backend into overwriting arbitrary files.
    """
    if not path or not os.path.isabs(path):
        return False
    try:
        st = os.lstat(path)
    except OSError:
        return False
    if not stat.S_ISREG(st.st_mode):
        return False
    if uid is not None and st.st_uid != uid:
        return False
    real = os.path.realpath(path)
    if real != os.path.normpath(path):
        return False
    allowed = ("/tmp/", f"/run/user/{uid}/" if uid is not None else "/run/user/",
               f"{os.path.realpath(home)}/" if home else "/home/")
    return any(real.startswith(prefix) for prefix in allowed)


def mangohud_config_path(decky=None):
    """The MangoHud config file Steam writes for mangoapp, or None."""
    uid, home = (None, None)
    if decky is not None:
        _, uid, home = session_user(decky)
    for pid in os.listdir("/proc"):
        if not pid.isdigit():
            continue
        try:
            proc_uid = os.stat(f"/proc/{pid}").st_uid
            if uid is not None and proc_uid != uid:
                continue
            with open(f"/proc/{pid}/comm") as f:
                if f.read().strip() != "mangoapp":
                    continue
            with open(f"/proc/{pid}/environ", "rb") as f:
                env = dict(kv.split(b"=", 1) for kv in f.read().split(b"\0") if b"=" in kv)
        except Exception:
            continue
        path = (env.get(b"MANGOHUD_CONFIGFILE") or b"").decode("utf-8", "replace")
        if path and _is_safe_mangohud_path(path, proc_uid, home):
            return path
    return None


def perf_overlay_state(decky=None):
    """
    Is Steam's performance overlay (MangoHud, drawn by mangoapp) showing?

    mangoapp runs for the whole Game Mode session, even with the overlay
    off, so its presence says nothing. Steam turns it on and off by writing
    MangoHud's config file (MANGOHUD_CONFIGFILE in mangoapp's environment):
    "no_display" in it means hidden.

    Returns (visible: bool | None, detail). None means it couldn't be read.
    """
    uid, home = (None, None)
    if decky is not None:
        _, uid, home = session_user(decky)
    for pid in os.listdir("/proc"):
        if not pid.isdigit():
            continue
        try:
            proc_uid = os.stat(f"/proc/{pid}").st_uid
            if uid is not None and proc_uid != uid:
                continue
            with open(f"/proc/{pid}/comm") as f:
                if f.read().strip() != "mangoapp":
                    continue
            with open(f"/proc/{pid}/environ", "rb") as f:
                env = dict(kv.split(b"=", 1) for kv in f.read().split(b"\0") if b"=" in kv)
        except Exception:
            continue
        path = (env.get(b"MANGOHUD_CONFIGFILE") or b"").decode("utf-8", "replace")
        if not path:
            return None, "mangoapp has no MANGOHUD_CONFIGFILE"
        if not _is_safe_mangohud_path(path, proc_uid, home):
            return None, "mangoapp config path failed safety check"
        try:
            with open(path) as f:
                lines = [l.strip() for l in f.read().splitlines()]
        except Exception as e:
            return None, f"can't read {path}: {e}"
        if not any(lines):
            return False, "MangoHud config is empty"
        hidden = any(l == "no_display" or l.startswith("no_display=1") for l in lines)
        return (not hidden), ("hidden (no_display)" if hidden else f"showing ({len([l for l in lines if l])} settings)")
    return False, "mangoapp isn't running"


def process_running(name):
    for pid in os.listdir("/proc"):
        if pid.isdigit():
            try:
                with open(f"/proc/{pid}/comm") as f:
                    if f.read().strip() == name:
                        return True
            except Exception:
                pass
    return False


def python():
    for p in ("/usr/bin/python3", "/usr/bin/python"):
        if os.path.exists(p):
            return p
    return "python3"


def free_port(preferred=None):
    """The preferred port if free, otherwise any free loopback port."""
    for port in ([preferred] if preferred else []) + [0]:
        s = socket.socket()
        try:
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            s.bind(("127.0.0.1", port))
            return s.getsockname()[1]
        except OSError:
            continue
        finally:
            s.close()
    raise RuntimeError("no free port")


def kill_stale(pidfile, script_path, allowed_uids=None):
    """
    Kill a helper left over from a previous plugin run (it would keep its
    port and the gamescope overlay slot), then forget it.

    Matches the full script path (as an exact argv entry) so unrelated
    processes on the system can never be terminated.
    """
    pidfile = Path(pidfile)
    target = str(script_path).encode()
    killed_pids = set()

    def _matches(pid_int):
        try:
            if allowed_uids is not None and os.stat(f"/proc/{pid_int}").st_uid not in allowed_uids:
                return False
            with open(f"/proc/{pid_int}/cmdline", "rb") as f:
                argv = [a for a in f.read().split(b"\0") if a]
            if not argv:
                return False
            exe = os.path.basename(argv[0])
            if not exe.startswith(b"python"):
                return False
            return any(a == target or a.endswith(b"/" + target) for a in argv[1:])
        except Exception:
            return False

    try:
        pid = int(pidfile.read_text().strip())
        if pid != os.getpid() and _matches(pid):
            os.kill(pid, signal.SIGTERM)
            killed_pids.add(pid)
    except Exception:
        pass
    # Also catch helpers started by older versions, which had no pidfile.
    for pid_str in os.listdir("/proc"):
        if not pid_str.isdigit():
            continue
        pid = int(pid_str)
        if pid == os.getpid() or pid in killed_pids:
            continue
        if _matches(pid):
            try:
                os.kill(pid, signal.SIGTERM)
                killed_pids.add(pid)
            except Exception:
                pass
    try:
        pidfile.unlink()
    except Exception:
        pass
    return bool(killed_pids)
