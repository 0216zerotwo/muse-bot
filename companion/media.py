"""Images, videos and files the companion sends into the chat.

Each one is copied into ``<companion dir>/media`` and served at a signed
``/api/media/<sig>/<name>`` URL, the shape the app already renders. Copying
keeps a chat's pictures after the agent's caches are cleaned, and only files
in that folder can ever be served.
"""

from __future__ import annotations

import base64
import contextlib
import hashlib
import hmac
import logging
import mimetypes
import os
import re
import secrets
import shutil
import time
import uuid
from pathlib import Path
from typing import Any, Optional

from .modules import net_safety, secrets_guard

logger = logging.getLogger(__name__)

_SAFE_NAME = re.compile(r"[^\w.\-一-鿿]+")
_DOWNLOAD_LIMIT = 200 * 1024 * 1024
MEDIA_PREFIX = "/api/media"
_MEDIA_URL_RE = re.compile(r"/api/media/([A-Za-z0-9_-]+)/([A-Za-z0-9_-]+)")


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


class MediaStore:
    def __init__(self, root: Path):
        self.root = Path(root) / "media"
        self._secret = self._load_secret(Path(root) / "media.key")

    @staticmethod
    def _load_secret(path: Path) -> bytes:
        # Stable across restarts: links in saved chats keep working.
        try:
            return bytes.fromhex(path.read_text(encoding="ascii").strip())
        except (OSError, ValueError):
            secret = secrets.token_bytes(32)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(secret.hex(), encoding="ascii")
            with contextlib.suppress(OSError):
                os.chmod(path, 0o600)
            return secret

    def sign(self, prefix: str, rel: str) -> str:
        """``<prefix>/<sig>/<payload>`` for a path under some served folder. The prefix is part of
        the signature, so a link for one folder never opens a file in another."""
        payload = _b64(rel.encode("utf-8"))
        return f"{prefix}/{_b64(self._mac(prefix, payload))}/{payload}"

    def verify(self, prefix: str, sig: str, payload: str) -> Optional[str]:
        """The relative path a signed link names, or None when the signature is wrong."""
        try:
            if not hmac.compare_digest(_unb64(sig), self._mac(prefix, payload)):
                return None
            return _unb64(payload).decode("utf-8")
        except (ValueError, UnicodeError):
            return None

    def _mac(self, prefix: str, payload: str) -> bytes:
        return hmac.new(self._secret, f"{prefix}\n{payload}".encode("utf-8"), hashlib.sha256).digest()[:16]

    def _sign(self, rel: str) -> str:
        return self.sign(MEDIA_PREFIX, rel)

    def _target(self, name: str) -> Path:
        clean = _SAFE_NAME.sub("_", Path(name).name).strip("._") or "file"
        self.root.mkdir(parents=True, exist_ok=True)
        return self.root / f"{uuid.uuid4().hex[:10]}-{clean}"

    def stage_file(self, path: str | Path, name: Optional[str] = None) -> Optional[dict[str, str]]:
        """Copy a local file in; ``{"url", "name"}`` for the chat, or None if it can't be read."""
        if secrets_guard.is_secret_path(path):
            logger.warning("companion: refused to stage protected file")
            return None
        source = Path(path).expanduser()
        if secrets_guard.is_secret_path(source) or not source.is_file():
            logger.warning("companion: media file not found or blocked")
            return None
        display = name or source.name
        target = self._target(display)
        shutil.copyfile(source, target)
        return {"url": self._sign(target.name), "name": display}

    async def stage_url(self, url: str, name: Optional[str] = None) -> Optional[dict[str, str]]:
        """Download a remote image/video so the phone loads it from this server (remote hosts may
        be unreachable from the phone, and their links expire)."""
        display = name or Path(url.split("?", 1)[0]).name or "image"
        downloaded: Optional[Path] = None
        try:
            downloaded, headers = await net_safety.async_download_to_file(
                url, self.root, max_bytes=_DOWNLOAD_LIMIT, timeout=60
            )
            if downloaded is None:
                return None
            if not Path(display).suffix:
                kind = headers.get("content-type", "").split(";")[0].strip()
                display += mimetypes.guess_extension(kind) or ""
            target = self._target(display)
            os.replace(downloaded, target)
            downloaded = None
        except Exception as exc:
            logger.warning("companion: could not download media %s: %s", url.split("?", 1)[0][:120], type(exc).__name__)
            return None
        finally:
            if downloaded is not None:
                downloaded.unlink(missing_ok=True)
        return {"url": self._sign(target.name), "name": display}

    def path_of(self, item: Optional[dict[str, str]]) -> Optional[str]:
        """The local copy behind a link this store made."""
        parts = (item or {}).get("url", "").split("/")
        path = self.resolve(parts[-2], parts[-1]) if len(parts) >= 2 else None
        return str(path) if path else None

    def resolve(self, sig: str, payload: str) -> Optional[Path]:
        """The file a signed URL names, or None when the signature or path is wrong."""
        rel = self.verify(MEDIA_PREFIX, sig, payload)
        return child_file(self.root, rel) if rel else None

    def _collect_referenced_media(self, store: Any) -> set[str]:
        chat_ids: list[str] = []
        seen_cids: set[str] = set()
        read_idx = getattr(store, "_read_index", None)
        if callable(read_idx):
            for cid in (read_idx() or {}).keys():
                s = str(cid)
                if s and s not in seen_cids:
                    seen_cids.add(s)
                    chat_ids.append(s)
        else:
            for row in (store.list() or ()):
                if isinstance(row, dict):
                    cid = str(row.get("key") or "").removeprefix("websocket:")
                    if cid and cid not in seen_cids:
                        seen_cids.add(cid)
                        chat_ids.append(cid)
        transcripts_dir = getattr(store, "_transcripts", None)
        if isinstance(transcripts_dir, Path) and transcripts_dir.is_dir():
            with contextlib.suppress(OSError):
                for p in transcripts_dir.glob("*.jsonl"):
                    if p.stem and p.stem not in seen_cids:
                        seen_cids.add(p.stem)
                        chat_ids.append(p.stem)

        referenced: set[str] = set()
        for cid in chat_ids:
            with contextlib.suppress(Exception):
                for ev in store.events(cid) or ():
                    if not isinstance(ev, dict):
                        continue
                    for item in ev.get("media_urls") or ():
                        if isinstance(item, dict) and (url := str(item.get("url") or "")):
                            if m := _MEDIA_URL_RE.search(url):
                                if rel := self.verify(MEDIA_PREFIX, m.group(1), m.group(2)):
                                    referenced.add(rel)
                                    referenced.add(Path(rel).name)
                    txt = ev.get("text")
                    if isinstance(txt, str) and MEDIA_PREFIX in txt:
                        for m in _MEDIA_URL_RE.finditer(txt):
                            if rel := self.verify(MEDIA_PREFIX, m.group(1), m.group(2)):
                                referenced.add(rel)
                                referenced.add(Path(rel).name)
        return referenced

    def prune_unreferenced(self, store: Any, *, min_age_seconds: float = 60.0) -> list[str]:
        """Remove unreferenced files in ``media/`` older than ``min_age_seconds``, keeping fork-shared items."""
        if store is None or not self.root.is_dir():
            return []
        referenced = self._collect_referenced_media(store)
        cutoff = time.time() - max(0.0, float(min_age_seconds))
        removed: list[str] = []
        with contextlib.suppress(OSError):
            for entry in sorted(self.root.iterdir()):
                if entry.name.startswith(".") or entry.is_symlink() or not entry.is_file():
                    continue
                if entry.name in referenced:
                    continue
                try:
                    st = entry.stat()
                except OSError:
                    continue
                if min_age_seconds > 0 and st.st_mtime > cutoff:
                    continue
                with contextlib.suppress(OSError):
                    entry.unlink()
                    removed.append(entry.name)
        return removed


def child_file(root: Path, rel: str) -> Optional[Path]:
    """``root/rel`` when it is an existing, non-hidden file inside ``root``."""
    if not rel or any(part.startswith(".") for part in Path(rel).parts):
        return None
    path = (root / rel).resolve()
    try:
        path.relative_to(root.resolve())
    except ValueError:
        return None
    return path if path.is_file() else None
