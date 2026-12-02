"""WEB-1 to WEB-4: serve the shared UI build without exposing the raw prerender bundle."""

import json
import os
from functools import cache
from html import escape
from pathlib import Path
from typing import TypedDict
from urllib.parse import quote

from fastapi import Request
from fastapi.responses import FileResponse, JSONResponse, Response

_ASSETS = ".pages.json"
_ROBOTS = "User-agent: *\nDisallow: /\n"
_FILES = {"robots.txt": ("robots", "text/plain"), "sitemap.xml": ("sitemap", "application/xml"), "llms.txt": ("llms", "text/plain")}


class Page(TypedDict):
    path: str
    anonymous: bool
    html: str
    markdown: str


class Bundle(TypedDict):
    pages: list[Page]
    notFound: str
    anonymous: dict[str, str]
    all: dict[str, str]
    agents: str | None


@cache
def _ui(root: Path) -> tuple[str, Bundle]:
    return (root / "index.html").read_text(), json.loads((root / _ASSETS).read_text())


def _quality(accept: str, media_type: str) -> float:
    quality = 0.0
    for part in accept.lower().split(","):
        media, *params = (s.strip() for s in part.split(";"))
        if media == media_type:
            try:
                q = float(next((p[2:] for p in params if p.startswith("q=")), "1"))
            except ValueError:
                continue
            if 0 <= q <= 1:
                quality = max(quality, q)
    return quality


def _document(body: str, media_type: str, status: int = 200, *, alternate: str | None = None) -> Response:
    headers = {"Cache-Control": "no-store"}
    if alternate is not None:
        headers["Vary"] = "Accept"
        headers["Link"] = f'<{alternate}?format=markdown>; rel="alternate"; type="text/markdown"'
    return Response(body, status_code=status, media_type=media_type, headers=headers)


def _matches(path: str, pattern: str) -> bool:
    return path == pattern or (pattern.endswith("/*") and path.startswith(pattern[:-1]) and "/" not in path[len(pattern) - 1 :])


def serve_page(request: Request, root: Path, path: str, provider: str | None, *, ai_train: bool) -> Response:
    if not (root / _ASSETS).is_file():
        return JSONResponse({"error": {"code": "no_ui", "message": "The UI isn't built: run npm run build."}}, 404)
    index, built = _ui(root)
    disabled = provider == "edge" or os.environ.get("AGC_PREVIEW_EXPIRES_AT") or request.headers.get("x-agc-preview") == "private"
    discovery = None if disabled else built["all"] if provider == "none" else built["anonymous"]
    path = path.rstrip("/")

    def origin() -> str:
        return escape((os.environ.get("AGENTCLOUD_APP_URL") or str(request.base_url)).rstrip("/"))

    def not_found() -> Response:
        return _document(built["notFound"], "text/html", 404)

    if path in _FILES:
        key, media = _FILES[path]
        if discovery is None:
            return _document(_ROBOTS, media) if path == "robots.txt" else not_found()
        override = root / path
        if override.is_file():
            return _document(override.read_text(), media)
        generated = discovery[key]
        if key != "llms":
            generated = generated.replace("__APP_ORIGIN__", origin()).replace("__AI_TRAIN__", "yes" if ai_train else "no")
        return _document(generated, media)
    if path == "agents.md":
        agents = built["agents"]
        return _document(agents, "text/markdown") if discovery is not None and agents is not None else not_found()
    for page in built["pages"]:
        if _matches(f"/{path}", page["path"]):
            if discovery is None or (provider != "none" and not page["anonymous"]):
                return _document(index, "text/html")
            encoded = quote(f"/{path}")
            accept = request.headers.get("accept", "")
            md = _quality(accept, "text/markdown")
            if request.query_params.get("format") == "markdown" or (md > 0 and md >= _quality(accept, "text/html")):
                return _document(page["markdown"], "text/markdown", alternate=encoded)
            return _document(page["html"].replace("__PAGE_URL__", origin() + encoded), "text/html", alternate=encoded)
    file = (root / path).resolve()
    if file.is_file() and root.resolve() in file.parents and file.name not in {_ASSETS, "index.html", *_FILES, "agents.md"}:
        return FileResponse(file)
    return not_found()
