"""
Steam screenshots on disk, for picking which one to send.

Steam keeps them under userdata/<account>/760/remote/<appid>/screenshots/,
with small thumbnails in a thumbnails/ folder next to them.
"""

import base64
import hashlib
from pathlib import Path


MAX_SCREENSHOT_BYTES = 25 * 1024 * 1024
MAX_THUMB_BYTES = 400_000


class Screenshots:
    def __init__(self, home):
        self.home = Path(home)
        self.by_id = {}

    def _roots(self):
        seen, roots = set(), []
        for r in (self.home / ".local/share/Steam/userdata", self.home / ".steam/steam/userdata",
                  self.home / ".steam/root/userdata"):
            try:
                real = r.resolve()
            except Exception:
                continue
            if real.is_dir() and real not in seen:
                seen.add(real)
                roots.append(real)
        return roots

    def _scan(self):
        files = []
        for root in self._roots():
            for shots in root.glob("*/760/remote/*/screenshots"):
                appid = shots.parent.name
                try:
                    entries = list(shots.iterdir())
                except OSError:
                    continue
                for f in entries:
                    if f.suffix.lower() in (".jpg", ".jpeg", ".png") and not f.is_symlink() and f.is_file():
                        try:
                            files.append((f.stat().st_mtime, appid, f))
                        except OSError:
                            pass
        files.sort(key=lambda x: x[0], reverse=True)
        return files

    def list(self, offset=0, limit=12):
        files = self._scan()
        offset = max(0, int(offset or 0))
        limit = max(1, min(100, int(limit or 12)))
        if offset == 0:
            self.by_id.clear()
        out = []
        for mtime, appid, f in files[offset:offset + limit]:
            sid = hashlib.sha1(str(f).encode()).hexdigest()[:16]
            self.by_id[sid] = f
            thumb = f.parent / "thumbnails" / f.name
            thumb_url = None
            try:
                if not thumb.is_symlink() and thumb.is_file() and thumb.stat().st_size < MAX_THUMB_BYTES:
                    thumb_url = self._data_url(thumb)
            except OSError:
                pass
            out.append({
                "id": sid,
                "appid": int(appid) if appid.isdigit() else 0,
                "time": mtime,
                "thumb": thumb_url,
            })
        return {"items": out, "total": len(files)}

    def path(self, sid):
        """Only ids handed out by list() resolve, so nothing else on disk can be read."""
        p = self.by_id.get(sid)
        if not p:
            return None
        try:
            if p.is_symlink() or not p.is_file() or p.stat().st_size > MAX_SCREENSHOT_BYTES:
                return None
        except OSError:
            return None
        return p

    def data_url(self, sid):
        p = self.path(sid)
        if not p:
            return None
        try:
            return self._data_url(p)
        except OSError:
            return None

    @staticmethod
    def _data_url(p):
        mime = "image/png" if p.suffix.lower() == ".png" else "image/jpeg"
        return f"data:{mime};base64," + base64.b64encode(p.read_bytes()).decode()

    def base64(self, sid):
        p = self.path(sid)
        if not p:
            return None, None
        try:
            return base64.b64encode(p.read_bytes()).decode(), p.name
        except OSError:
            return None, None
