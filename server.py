"""
Локальный сервер: Mangalib через JSON API (api.cdnlibs.org), как в расширении LibGroup,
затем сборка главы в PDF из URL картинок.
"""

from __future__ import annotations

import io
import json
import os
import re
import secrets
import threading
import time
from functools import lru_cache
from urllib.parse import parse_qs, unquote, urlparse

import httpx
import img2pdf
from PIL import Image
from flask import Flask, jsonify, request, send_file

app = Flask(__name__, static_folder="public", static_url_path="")

BASE_SITE = "https://mangalib.me"
API_BASE = os.environ.get("MANGALIB_API", "https://api.cdnlibs.org").rstrip("/")
SITE_ID = int(os.environ.get("MANGALIB_SITE_ID", "1"))
IMAGE_SERVER_ID = os.environ.get("MANGALIB_IMAGE_SERVER", "compress")


def _to_jpeg_bytes(raw: bytes) -> bytes:
    im = Image.open(io.BytesIO(raw))
    if im.mode != "RGB":
        im = im.convert("RGB")
    out = io.BytesIO()
    im.save(out, format="JPEG", quality=90, optimize=True)
    return out.getvalue()


def lib_headers() -> dict[str, str]:
    return {
        "User-Agent": (
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
            "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36"
        ),
        "Referer": f"{BASE_SITE}/",
        "Accept": "application/json, text/plain, */*",
        "Site-Id": str(SITE_ID),
    }


IMAGE_HEADERS = {
    "User-Agent": lib_headers()["User-Agent"],
    "Referer": f"{BASE_SITE}/",
    "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
}

_jobs_lock = threading.Lock()
_pdf_jobs: dict[str, dict] = {}


def _safe_pdf_basename(name: str, max_len: int = 200) -> str:
    """Имя файла без пути: кириллица сохраняется, убираются символы, опасные для ОС."""
    s = (name or "").strip()
    if not s:
        return "manga"
    for ch in '\\/:*?"<>|\n\r\t':
        s = s.replace(ch, " ")
    s = re.sub(r"\s+", " ", s).strip()
    if not s:
        return "manga"
    return s[:max_len]


def _pdf_job_worker(job_id: str, urls: list[str], title_safe: str) -> None:
    total = len(urls)
    try:
        with _jobs_lock:
            if (_pdf_jobs.get(job_id) or {}).get("cancelled"):
                _pdf_jobs[job_id]["state"] = "cancelled"
                _pdf_jobs[job_id]["error"] = "Отменено"
                return
            _pdf_jobs[job_id]["state"] = "downloading"
            _pdf_jobs[job_id]["total"] = total
            _pdf_jobs[job_id]["done"] = 0

        image_bytes_list: list[bytes] = []
        with httpx.Client(http2=True, timeout=60.0, follow_redirects=True) as client:
            for i, u in enumerate(urls):
                with _jobs_lock:
                    meta = _pdf_jobs.get(job_id) or {}
                    if meta.get("cancelled"):
                        _pdf_jobs[job_id]["state"] = "cancelled"
                        _pdf_jobs[job_id]["error"] = "Отменено"
                        return
                r = client.get(u, headers=IMAGE_HEADERS)
                if r.status_code != 200:
                    with _jobs_lock:
                        _pdf_jobs[job_id]["state"] = "error"
                        _pdf_jobs[job_id]["error"] = (
                            f"Страница {i + 1}/{total}: HTTP {r.status_code}"
                        )
                        _pdf_jobs[job_id]["failed_index"] = i
                        _pdf_jobs[job_id]["failed_url"] = u
                    return
                image_bytes_list.append(r.content)
                with _jobs_lock:
                    _pdf_jobs[job_id]["done"] = i + 1

        with _jobs_lock:
            if (_pdf_jobs.get(job_id) or {}).get("cancelled"):
                _pdf_jobs[job_id]["state"] = "cancelled"
                _pdf_jobs[job_id]["error"] = "Отменено"
                return
            _pdf_jobs[job_id]["state"] = "building"

        jpeg_parts = [_to_jpeg_bytes(b) for b in image_bytes_list]
        pdf_bytes = img2pdf.convert(*[io.BytesIO(b) for b in jpeg_parts])

        with _jobs_lock:
            if (_pdf_jobs.get(job_id) or {}).get("cancelled"):
                _pdf_jobs[job_id]["state"] = "cancelled"
                _pdf_jobs[job_id]["error"] = "Отменено"
                return
            _pdf_jobs[job_id]["pdf_bytes"] = pdf_bytes
            _pdf_jobs[job_id]["state"] = "done"
            _pdf_jobs[job_id]["done"] = total
    except Exception as e:
        with _jobs_lock:
            if job_id in _pdf_jobs:
                if _pdf_jobs[job_id].get("cancelled"):
                    _pdf_jobs[job_id]["state"] = "cancelled"
                    _pdf_jobs[job_id]["error"] = "Отменено"
                else:
                    _pdf_jobs[job_id]["state"] = "error"
                    _pdf_jobs[job_id]["error"] = str(e)


def _cleanup_old_jobs(max_age_sec: float = 1800.0) -> None:
    """Удаляет только завершённые/ошибочные задачи, чтобы не копить память."""
    now = time.monotonic()
    with _jobs_lock:
        for jid, meta in list(_pdf_jobs.items()):
            age = now - meta.get("created_mono", now)
            st = meta.get("state")
            if age < max_age_sec:
                continue
            if st in ("error", "cancelled") or (st == "done" and meta.get("pdf_bytes")):
                _pdf_jobs.pop(jid, None)


@lru_cache(maxsize=1)
def _constants_payload() -> dict:
    with httpx.Client(http2=True, timeout=httpx.Timeout(60.0), headers=lib_headers()) as client:
        r = client.get(
            f"{API_BASE}/api/constants",
            params=[("fields[]", "imageServers")],
        )
        r.raise_for_status()
        return r.json()["data"]


def _image_server_base() -> str:
    data = _constants_payload()
    servers = data.get("imageServers") or []
    for s in servers:
        if s.get("id") == IMAGE_SERVER_ID and SITE_ID in (s.get("site_ids") or []):
            return (s.get("url") or "").rstrip("/")
    for s in servers:
        if SITE_ID in (s.get("site_ids") or []):
            return (s.get("url") or "").rstrip("/")
    raise RuntimeError("Не найден сервер картинок в /api/constants")


def _normalize_manga_url(url: str) -> str:
    url = url.strip()
    if not url.startswith("http"):
        url = f"{BASE_SITE}/{url.lstrip('/')}"
    return url


def _segment_from_manga_page_url(url: str) -> str | None:
    """Достаёт сегмент из /manga/... или /ru/manga/..."""
    path = urlparse(url).path.strip("/")
    parts = path.split("/")
    if len(parts) >= 2 and parts[-2] == "manga":
        return unquote(parts[-1])
    if len(parts) >= 3 and parts[-3] == "ru" and parts[-2] == "manga":
        return unquote(parts[-1])
    return None


def _parse_read_chapter_url(url: str) -> dict | None:
    """
    https://mangalib.me/ru/9253--slug/read/v1/c1?bid=...
    или /ru/manga/slug/read/... (если встретится)
    """
    u = urlparse(url.strip())
    path = u.path
    m = re.search(r"/(?:ru/)?([^/]+)/read/v(\d+)/c([^/?]+)", path)
    if not m:
        return None
    slug_url, volume, number = m.group(1), m.group(2), unquote(m.group(3))
    qs = parse_qs(u.query)
    bid = (qs.get("bid") or [None])[0]
    branch_id = int(bid) if bid and str(bid).isdigit() else None
    return {
        "slug_url": unquote(slug_url),
        "volume": volume,
        "number": number,
        "branch_id": branch_id,
    }


def _api_get(path: str) -> dict:
    with httpx.Client(http2=True, timeout=httpx.Timeout(90.0), headers=lib_headers()) as client:
        r = client.get(f"{API_BASE}{path}")
        if r.status_code == 404:
            try:
                detail = r.json()
            except Exception:
                detail = {}
            raise RuntimeError(
                detail.get("message")
                or "404: возможно нужна авторизация (18+) или неверная ссылка."
            )
        if r.status_code in (419, 401):
            raise RuntimeError("401/419: обновите сайт или попробуйте другой MANGALIB_API в .env")
        r.raise_for_status()
        return r.json()


def _resolve_slug_url(segment: str) -> tuple[str, str]:
    """
    segment: короткий slug или уже 'id--slug'.
    Возвращает (slug_url, title).
    """
    segment = segment.strip().strip("/")
    if "--" in segment:
        j = _api_get(f"/api/manga/{segment}")
        data = j["data"]
        title = data.get("rus_name") or data.get("name") or segment
        return segment, title

    j = _api_get(f"/api/manga/{segment}")
    data = j["data"]
    slug_url = data.get("slug_url")
    if not slug_url:
        mid = data.get("id")
        slug = data.get("slug") or segment
        if mid is not None:
            slug_url = f"{mid}--{slug}"
    if not slug_url or "--" not in str(slug_url):
        raise RuntimeError("API не вернул slug_url (ожидался формат id--slug).")
    title = data.get("rus_name") or data.get("name") or segment
    return str(slug_url), str(title)


def _pick_branch(ch: dict) -> tuple[dict | None, int | None]:
    branches = ch.get("branches") or []
    if not branches:
        return None, None
    for b in branches:
        rv = b.get("restricted_view") or {}
        if rv.get("is_open", True):
            return b, b.get("branch_id")
    b0 = branches[0]
    return b0, b0.get("branch_id")


def _fetch_chapter_list(slug_url: str) -> list[dict]:
    j = _api_get(f"/api/manga/{slug_url}/chapters")
    raw = j.get("data") or []
    out: list[dict] = []
    for ch in raw:
        vol = str(ch.get("volume", ""))
        num = str(ch.get("number", ""))
        name = (ch.get("name") or "").strip()
        br, bid = _pick_branch(ch)
        if br is None:
            continue
        open_ok = (br.get("restricted_view") or {}).get("is_open", True)
        label_name = name
        if not open_ok:
            label_name = f"[закрыта] {name}".strip()
        out.append(
            {
                "volume": vol,
                "number": num,
                "name": label_name,
                "chapter_name": name,
                "branch_id": bid,
                "slug_url": slug_url,
                "restricted": not open_ok,
            }
        )
    return out


def _chapter_query_path(slug_url: str, volume: str, number: str, branch_id: int | None) -> str:
    if branch_id is not None:
        return (
            f"/api/manga/{slug_url}/chapter?"
            f"&branch_id={branch_id}&volume={volume}&number={number}"
        )
    return f"/api/manga/{slug_url}/chapter?&volume={volume}&number={number}"


def _fetch_chapter_pages(
    slug_url: str, volume: str, number: str, branch_id: int | None
) -> tuple[list[str], str]:
    """Список URL страниц и человекочитаемое имя главы из ответа API (если есть)."""
    path = _chapter_query_path(slug_url, volume, number, branch_id)
    j = _api_get(path)
    data = j.get("data") or {}
    pages = data.get("pages") or []
    raw_title = data.get("name") or data.get("chapter_name") or data.get("title")
    chapter_name = (str(raw_title).strip() if raw_title else "") or ""
    base = _image_server_base()

    def _pg_idx(p: dict) -> int:
        s = p.get("slug", 0)
        try:
            return int(s)
        except (TypeError, ValueError):
            return 0

    ordered = sorted(pages, key=_pg_idx)
    urls: list[str] = []
    for p in ordered:
        u = p.get("url") or ""
        if u.startswith("http"):
            urls.append(u)
        elif u.startswith("/"):
            urls.append(f"{base}{u}")
        else:
            urls.append(f"{base}/{u}")
    return urls, chapter_name


@app.get("/")
def index():
    return app.send_static_file("index.html")


@app.post("/api/manga")
def api_manga():
    payload = request.get_json(force=True, silent=True) or {}
    raw = (payload.get("url") or "").strip()
    if not raw:
        return jsonify({"error": "Нужен JSON: {\"url\": \"...\"}"}), 400

    url = _normalize_manga_url(raw)
    host = urlparse(url).netloc.lower()
    if "mangalib.me" not in host:
        return jsonify({"error": "Поддерживается только mangalib.me"}), 400

    segment = _segment_from_manga_page_url(url)
    if not segment:
        return (
            jsonify(
                {
                    "error": "BAD_URL",
                    "hint": "Нужна ссылка вида …/manga/slug или …/ru/manga/slug",
                }
            ),
            400,
        )

    try:
        slug_url, title = _resolve_slug_url(segment)
        chapters = _fetch_chapter_list(slug_url)
    except RuntimeError as e:
        return jsonify({"error": "API_ERROR", "hint": str(e)}), 422
    except httpx.HTTPError as e:
        return jsonify({"error": "HTTP_ERROR", "hint": str(e)}), 502

    return jsonify(
        {
            "slug_url": slug_url,
            "title": title,
            "chapters": chapters,
        }
    )


@app.post("/api/pages")
def api_pages():
    payload = request.get_json(force=True, silent=True) or {}
    manga_url = (payload.get("manga_url") or "").strip()
    chapter = payload.get("chapter")

    try:
        if manga_url:
            host = urlparse(manga_url).netloc.lower()
            if "mangalib.me" not in host:
                return jsonify({"error": "Поддерживается только mangalib.me"}), 400
            parsed = _parse_read_chapter_url(manga_url)
            if not parsed:
                return (
                    jsonify(
                        {
                            "error": "BAD_URL",
                            "hint": "Для прямой ссылки нужен URL чтения: …/ru/id--slug/read/v…/c…",
                        }
                    ),
                    400,
                )
            urls, chapter_name = _fetch_chapter_pages(
                parsed["slug_url"],
                parsed["volume"],
                parsed["number"],
                parsed["branch_id"],
            )
            try:
                _, manga_title = _resolve_slug_url(parsed["slug_url"])
            except Exception:
                manga_title = None
            return jsonify(
                {
                    "urls": urls,
                    "manga_title": manga_title,
                    "volume": parsed["volume"],
                    "number": parsed["number"],
                    "chapter_name": chapter_name,
                }
            )

        if isinstance(chapter, str):
            chapter = json.loads(chapter)
        if not isinstance(chapter, dict):
            return jsonify({"error": "Нужен объект chapter или manga_url"}), 400

        slug_url = (chapter.get("slug_url") or "").strip()
        volume = str(chapter.get("volume", ""))
        number = str(chapter.get("number", ""))
        branch_id = chapter.get("branch_id")
        if branch_id is not None:
            branch_id = int(branch_id)
        if not slug_url or not volume or not number:
            return jsonify({"error": "В chapter нужны slug_url, volume, number"}), 400

        urls, chapter_name = _fetch_chapter_pages(slug_url, volume, number, branch_id)
        return jsonify(
            {
                "urls": urls,
                "volume": volume,
                "number": number,
                "chapter_name": chapter_name,
            }
        )
    except RuntimeError as e:
        return jsonify({"error": "API_ERROR", "hint": str(e)}), 422
    except httpx.HTTPError as e:
        return jsonify({"error": "HTTP_ERROR", "hint": str(e)}), 502


@app.post("/api/pdf/start")
def api_pdf_start():
    """Запускает сборку PDF в фоне; прогресс смотрите через GET /api/pdf/status/<id>."""
    payload = request.get_json(force=True, silent=True) or {}
    urls = payload.get("urls") or []
    title = _safe_pdf_basename(payload.get("title") or "chapter")

    if not urls or not isinstance(urls, list):
        return jsonify({"error": "Нужен массив urls с прямыми ссылками на изображения"}), 400

    _cleanup_old_jobs()
    job_id = secrets.token_urlsafe(16)
    created = time.monotonic()
    with _jobs_lock:
        _pdf_jobs[job_id] = {
            "state": "queued",
            "done": 0,
            "total": len(urls),
            "error": None,
            "pdf_bytes": None,
            "title": title,
            "created_mono": created,
            "cancelled": False,
        }

    thread = threading.Thread(
        target=_pdf_job_worker,
        args=(job_id, urls, title),
        daemon=True,
    )
    thread.start()
    return jsonify({"job_id": job_id, "total": len(urls)})


@app.get("/api/pdf/status/<job_id>")
def api_pdf_status(job_id: str):
    with _jobs_lock:
        meta = _pdf_jobs.get(job_id)
    if not meta:
        return jsonify({"error": "UNKNOWN_JOB"}), 404

    body = {
        "state": meta["state"],
        "done": meta.get("done", 0),
        "total": meta.get("total", 0),
    }
    if meta["state"] == "error":
        body["error"] = meta.get("error")
        body["failed_index"] = meta.get("failed_index")
        body["failed_url"] = meta.get("failed_url")
    if meta["state"] == "cancelled":
        body["error"] = meta.get("error") or "Отменено"
    return jsonify(body)


@app.post("/api/pdf/cancel/<job_id>")
def api_pdf_cancel(job_id: str):
    with _jobs_lock:
        meta = _pdf_jobs.get(job_id)
        if not meta:
            return jsonify({"error": "UNKNOWN_JOB"}), 404
        st = meta.get("state")
        if st in ("done", "error", "cancelled"):
            return jsonify({"ok": True, "state": st})
        meta["cancelled"] = True
    return jsonify({"ok": True})


@app.get("/api/pdf/result/<job_id>")
def api_pdf_result(job_id: str):
    with _jobs_lock:
        meta = _pdf_jobs.pop(job_id, None)
    if not meta or meta["state"] != "done" or not meta.get("pdf_bytes"):
        return jsonify({"error": "NOT_READY", "hint": "Задача не готова или уже скачана"}), 400

    title = meta["title"]
    pdf_bytes = meta["pdf_bytes"]
    return send_file(
        io.BytesIO(pdf_bytes),
        mimetype="application/pdf",
        as_attachment=True,
        download_name=f"{title}.pdf",
    )


@app.post("/api/pdf")
def api_pdf():
    """Синхронная сборка PDF (без прогресса), для совместимости."""
    payload = request.get_json(force=True, silent=True) or {}
    urls = payload.get("urls") or []
    title = _safe_pdf_basename(payload.get("title") or "chapter")

    if not urls or not isinstance(urls, list):
        return jsonify({"error": "Нужен массив urls с прямыми ссылками на изображения"}), 400

    image_bytes_list: list[bytes] = []
    with httpx.Client(http2=True, timeout=60.0, follow_redirects=True) as client:
        for i, u in enumerate(urls):
            r = client.get(u, headers=IMAGE_HEADERS)
            if r.status_code != 200:
                return (
                    jsonify(
                        {
                            "error": "IMAGE_FETCH_FAILED",
                            "index": i,
                            "status": r.status_code,
                            "url": u,
                        }
                    ),
                    502,
                )
            image_bytes_list.append(r.content)

    try:
        jpeg_parts = [_to_jpeg_bytes(b) for b in image_bytes_list]
        pdf_bytes = img2pdf.convert(*[io.BytesIO(b) for b in jpeg_parts])
    except Exception as e:
        return jsonify({"error": "PDF_BUILD_FAILED", "detail": str(e)}), 500

    return send_file(
        io.BytesIO(pdf_bytes),
        mimetype="application/pdf",
        as_attachment=True,
        download_name=f"{title}.pdf",
    )


if __name__ == "__main__":
    host = os.environ.get("MANGALIB_HOST", "127.0.0.1")
    port = int(os.environ.get("MANGALIB_PORT", "8765"))
    app.run(host=host, port=port, debug=True)
