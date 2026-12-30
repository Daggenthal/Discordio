"""
Update check against Discordio's GitHub releases.

Channels:
  stable  releases marked as full releases (e.g. v1.0.0, promoted with the
          "Promote a build to stable" workflow)
  beta    every build CI publishes (e.g. v1.0.0-beta.133), newest first
The QAM hands the zip to Decky's own installer, which reloads the plugin in
place, so updating never needs Desktop Mode or a Decky restart.
"""

import re

from aiohttp import ClientSession, ClientTimeout  # type: ignore

from . import diag
from .vencord import ssl_context

RELEASES_API = "https://api.github.com/repos/Daggenthal/Discordio/releases?per_page=100"
LATEST_API = "https://api.github.com/repos/Daggenthal/Discordio/releases/latest"

_SEMVER_RE = re.compile(
    r"^v?(\d+)\.(\d+)(?:\.(\d+))?(?:[-.]?(beta|alpha|rc|build)[.-]?(\d+))?$",
    re.IGNORECASE,
)


def build_number(version):
    """Extract the numeric beta/build suffix (e.g. 1.0.0-beta.133 -> 133), or 0."""
    m = re.search(r"(?:beta|build|rc|alpha)[.-]?(\d+)", version or "", re.IGNORECASE)
    return int(m.group(1)) if m else 0


def version_key(version):
    """
    Comparable tuple (major, minor, patch, is_stable, pre_num) supporting both
    SemVer (v1.0.0, v1.0.0-beta.133) and legacy build tags (0.1.0-build.132, build-132).
    Stable releases sort above beta releases of the same major.minor.patch.
    """
    s = (version or "").strip()
    if not s or s.lower() == "dev":
        return (0, 0, 0, 0, 0)
    m = _SEMVER_RE.match(s)
    if m:
        major, minor, patch = int(m.group(1)), int(m.group(2)), int(m.group(3) or 0)
        pre_kind, pre_num = m.group(4), int(m.group(5) or 0)
        is_stable = 0 if pre_kind else 1
        return (major, minor, patch, is_stable, pre_num)
    b = build_number(s)
    if b:
        return (0, 1, 0, 0, b)
    return (0, 0, 0, 0, 0)


def display_version(version):
    """Human-readable version label (e.g. v1.0.0, v1.0.0-beta.133, build 132)."""
    s = (version or "").strip()
    if not s or s.lower() == "dev":
        return "local build"
    if _SEMVER_RE.match(s):
        return s if s.startswith("v") else f"v{s}"
    b = build_number(s)
    return f"build {b}" if b else s


async def check(current, channel="stable"):
    channel = "beta" if channel == "beta" else "stable"
    cur_key = version_key(current)
    cur_label = display_version(current)
    info = {
        "current": current,
        "current_label": cur_label,
        "current_build": build_number(current),
        "available": False,
        "channel": channel,
    }
    headers = {"Accept": "application/vnd.github+json", "User-Agent": "Discordio"}
    releases = []
    try:
        async with ClientSession(timeout=ClientTimeout(total=15)) as s:
            async with s.get(RELEASES_API, ssl=ssl_context(), headers=headers) as r:
                if r.status != 200:
                    info["error"] = f"GitHub returned HTTP {r.status}"
                    diag.set("updates", diag.WARN, info["error"])
                    return info
                chunk = await r.json()
                if isinstance(chunk, list):
                    releases.extend(chunk)
            if channel == "stable":
                async with s.get(LATEST_API, ssl=ssl_context(), headers=headers) as r:
                    if r.status == 200:
                        latest_rel = await r.json()
                        if isinstance(latest_rel, dict):
                            releases.append(latest_rel)
    except Exception as e:
        info["error"] = f"{type(e).__name__}: {e}"
        diag.set("updates", diag.WARN, f"couldn't check: {info['error']}")
        return info

    best = None
    for rel in releases:
        if rel.get("draft"):
            continue
        if channel == "stable" and rel.get("prerelease"):
            continue
        tag = rel.get("tag_name", "")
        key = version_key(tag)
        asset = next((a for a in rel.get("assets", []) if a.get("name", "").endswith(".zip")), None)
        if key > (0, 0, 0, 0, 0) and asset and (best is None or key > best[0]):
            best = (key, rel, asset)
    if best:
        key, rel, asset = best
        tag = rel.get("tag_name", "")
        latest_ver = tag.lstrip("v") if tag else ""
        info.update(
            latest=rel.get("name") or display_version(tag),
            latest_build=build_number(tag),
            version=latest_ver or tag,
            url=asset["browser_download_url"],
            notes=(rel.get("body") or "")[:400],
            available=(cur_key > (0, 0, 0, 0, 0) and key > cur_key),
        )
    if not best and channel == "stable":
        info["note"] = "no stable release yet; the beta channel has the latest builds"
    diag.set("updates", diag.OK,
             f"{cur_label} ({channel})"
             + (f", {info.get('latest')} available" if info["available"] else ", up to date"))
    return info
