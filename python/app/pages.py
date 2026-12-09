"""WEB-1 to WEB-4: serve the shared UI build without exposing the raw prerender bundle."""

import json
import os
import time
from functools import cache
from html import escape
from pathlib import Path
from threading import Lock
from typing import TypedDict
from urllib.parse import quote

import httpx
from fastapi import Request
from fastapi.responses import FileResponse, JSONResponse, Response

_ASSETS = ".pages.json"
_ROBOTS = "User-agent: *\nDisallow: /\n"
_FILES = {"robots.txt": ("robots", "text/plain"), "sitemap.xml": ("sitemap", "application/xml"), "llms.txt": ("llms", "text/plain")}


class Page(TypedDict):
    path: str
    anonymous: bool
    transactional: bool
    html: str
    markdown: str


class Bundle(TypedDict):
    pages: list[Page]
    notFound: str
    anonymous: dict[str, str] | None
    all: dict[str, str] | None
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


# APP-14: Cache both hits and misses so page traffic doesn't consume the brand endpoint's read budget.
_preview_lock = Lock()
_preview_result: tuple[str, float, str] = ("", 0, "")


def _preview_tags(app_url: str | None) -> str:
    global _preview_result
    if not app_url:
        return ""
    with _preview_lock:
        origin, expires, tags = _preview_result
        if app_url == origin and time.monotonic() < expires:
            return tags
        tags = ""
        try:
            origin_url = httpx.URL(app_url)
            if origin_url.scheme in ("http", "https") and origin_url.host:
                url = origin_url.copy_with(username=None, password=None, path="/.agc/brand/preview.png", query=None, fragment=None)
                r = httpx.head(url, follow_redirects=False, timeout=1)
                if r.status_code == 200 and r.headers.get("content-type") == "image/png":
                    image = escape(str(url))
                    tags = (
                        f'<meta property="og:image" content="{image}"><meta name="twitter:image" content="{image}">'
                        '<meta name="twitter:card" content="summary_large_image">'
                    )
        except (httpx.InvalidURL, httpx.HTTPError):
            pass
        _preview_result = (app_url, time.monotonic() + 30, tags)
        return tags


def _with_head(html: str, tags: str) -> str:
    return html.replace("</head>", f"{tags}</head>", 1)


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
            public_page = discovery is not None and (provider == "none" or page["anonymous"])
            encoded = quote(f"/{path}")
            # WEB-2: Preserve the previous HTML for the current audience, but don't negotiate Markdown.
            if page["transactional"]:
                html = page["html"].replace("__PAGE_URL__", origin() + encoded) if public_page else index
                return _document(_with_head(html, '<meta name="robots" content="noindex">'), "text/html")
            if not public_page:
                return _document(index, "text/html")
            accept = request.headers.get("accept", "")
            md = _quality(accept, "text/markdown")
            if request.query_params.get("format") == "markdown" or (md > 0 and md >= _quality(accept, "text/html")):
                return _document(page["markdown"], "text/markdown", alternate=encoded)
            tags = _preview_tags(os.environ.get("AGENTCLOUD_APP_URL"))
            html = page["html"].replace("__PAGE_URL__", origin() + encoded)
            return _document(_with_head(html, tags), "text/html", alternate=encoded)
    file = (root / path).resolve()
    if file.is_file() and root.resolve() in file.parents and file.name not in {_ASSETS, "index.html", *_FILES, "agents.md"}:
        return FileResponse(file, headers={"Cache-Control": "no-cache"})
    return not_found()
