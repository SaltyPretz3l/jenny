"""Dev-only before/after benchmark for the fetch_url main-content extraction (row 185).

Run from the worktree root:

    .venv\\Scripts\\python.exe scripts\\perf\\fetch-extract-bench.py [--urls FILE] [--json]

For every page it measures characters and estimated tokens (ceil(chars / 4), the sidecar's
fallback estimate) of these conversions:

- released: the regex fallback the released app uses today (no html2text installed)
- html2text: ``convert_html_to_markdown`` when html2text imports, else ``-``
- main / full: ``convert_html_for_fetch`` in each content mode, ``-`` until that function exists

Pages are the fixtures in tests/fixtures/web-extract by default, or the URLs in ``--urls FILE``.
The script reads the repository and the network only; it never writes a file and never runs in CI.
"""

from __future__ import annotations

import argparse
import importlib
import importlib.util
import json
import math
import sys
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
FIXTURE_DIR = ROOT / "tests" / "fixtures" / "web-extract"
FIXTURE_URL_BASE = "https://fixture.example/"
EXTRACT_MODULE = "sidecar.ai.tools.builtins.web_extract"
CONVERSIONS = ("released", "html2text", "main", "full")
CHARS_PER_TOKEN = 4
MAX_FETCH_BYTES = 1_048_576
FETCH_TIMEOUT_SECONDS = 15
ALLOWED_SCHEMES = ("http", "https")
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"
)
EXIT_BAD_ARGUMENT = 2
MISSING = "-"


@dataclass(frozen=True)
class Page:
    name: str
    url: str
    html: str
    article: bool


# --------------------------------------------------------------------------- loading pages


def load_fixture_pages() -> list[Page]:
    pages: list[Page] = []
    for html_path in sorted(FIXTURE_DIR.glob("*.html")):
        article = False
        meta_path = html_path.with_suffix(".json")
        if meta_path.is_file():
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            article = bool(meta.get("article", False))
        pages.append(
            Page(
                name=html_path.stem,
                url=FIXTURE_URL_BASE + html_path.stem,
                html=html_path.read_text(encoding="utf-8"),
                article=article,
            )
        )
    return pages


class _SchemeCheckedRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req: Any, *rest: Any) -> Any:
        newurl = str(rest[-1])  # (fp, code, msg, headers, newurl)
        if urllib.parse.urlsplit(newurl).scheme not in ALLOWED_SCHEMES:
            raise urllib.error.URLError(f"redirect to a disallowed scheme: {newurl}")
        return super().redirect_request(req, *rest)


def read_url_list(path: Path) -> list[str]:
    urls: list[str] = []
    for line in path.read_text(encoding="utf-8").splitlines():
        stripped = line.strip()
        if stripped and not stripped.startswith("#"):
            urls.append(stripped)
    return urls


def fetch_page(url: str) -> Page:
    if urllib.parse.urlsplit(url).scheme not in ALLOWED_SCHEMES:
        raise ValueError("only http and https URLs are fetched")
    opener = urllib.request.build_opener(_SchemeCheckedRedirects)
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with opener.open(request, timeout=FETCH_TIMEOUT_SECONDS) as response:
        charset = response.headers.get_content_charset() or "utf-8"
        body = response.read(MAX_FETCH_BYTES)
    return Page(name=url, url=url, html=body.decode(charset, errors="replace"), article=True)


def fetch_pages(urls: list[str]) -> list[Page]:
    pages: list[Page] = []
    for url in urls:
        try:
            pages.append(fetch_page(url))
        except (OSError, ValueError, LookupError) as exc:
            print(f"skipped {url}: {exc}", file=sys.stderr)
    return pages


# --------------------------------------------------------------------------- measuring


def measure(markdown: str) -> dict[str, Any]:
    chars = len(markdown)
    return {"chars": chars, "tokens": math.ceil(chars / CHARS_PER_TOKEN)}


def convert_released(extract: Any, html: str) -> dict[str, Any]:
    sanitized, _ = extract.sanitize_html_for_markdown(html)
    markdown = extract._collapse_markdown(extract._FallbackHtml2Text().handle(sanitized))
    return measure(markdown)


def convert_html2text(extract: Any, html: str) -> dict[str, Any] | None:
    if importlib.util.find_spec("html2text") is None:
        return None
    markdown, _ = extract.convert_html_to_markdown(html)
    return measure(markdown)


def convert_for_fetch(extract: Any, page: Page, mode: str) -> dict[str, Any] | None:
    convert = getattr(extract, "convert_html_for_fetch", None)
    if convert is None:
        return None
    try:
        result = convert(page.html, content_mode=mode, main_content=True, base_url=page.url)
    except ImportError:  # a module the converter needs is still being written by another lane
        return None
    row = measure(result.markdown)
    extraction = result.extraction or {}
    row["returned"] = str(extraction.get("returned", ""))
    row["reason"] = str(extraction.get("reason", ""))
    return row


def measure_page(extract: Any, page: Page) -> dict[str, Any]:
    conversions: dict[str, dict[str, Any] | None] = {
        "released": convert_released(extract, page.html),
        "html2text": convert_html2text(extract, page.html),
        "main": convert_for_fetch(extract, page, "main"),
        "full": convert_for_fetch(extract, page, "full"),
    }
    return {"name": page.name, "article": page.article, "conversions": conversions}


def total_row(rows: list[dict[str, Any]], key: str) -> dict[str, Any] | None:
    """Sum one conversion over pages; None when any page lacks it or there are no pages."""
    measured = [row["conversions"][key] for row in rows]
    if not measured or any(item is None for item in measured):
        return None
    chars = sum(item["chars"] for item in measured)
    tokens = sum(item["tokens"] for item in measured)
    return {"chars": chars, "tokens": tokens}


def totals(rows: list[dict[str, Any]]) -> dict[str, dict[str, Any] | None]:
    return {key: total_row(rows, key) for key in CONVERSIONS}


def reduction_percent(totals_by_key: dict[str, Any], baseline: str) -> float | None:
    main = totals_by_key.get("main")
    base = totals_by_key.get(baseline)
    if main is None or base is None or base["tokens"] == 0:
        return None
    return round(100.0 * (1.0 - main["tokens"] / base["tokens"]), 1)


def build_report(extract: Any, pages: list[Page]) -> dict[str, Any]:
    rows = [measure_page(extract, page) for page in pages]
    article_totals = totals([row for row in rows if row["article"]])
    all_totals = totals(rows)
    notes: list[str] = []
    if rows and all(row["conversions"]["main"] is None for row in rows):
        notes.append("the new converter is not built yet: the main and full columns show -.")
    if importlib.util.find_spec("html2text") is None:
        notes.append("html2text is not installed: its column shows -.")
    return {
        "pages": rows,
        "totals": {"article": article_totals, "all": all_totals},
        "main_token_reduction_percent": {
            "against_released": reduction_percent(article_totals, "released"),
            "against_html2text": reduction_percent(article_totals, "html2text"),
        },
        "notes": notes,
    }


# --------------------------------------------------------------------------- rendering


def cells(item: dict[str, Any] | None) -> list[str]:
    if item is None:
        return [MISSING, MISSING]
    return [f"{item['chars']:,}", f"{item['tokens']:,}"]


def returned_cell(item: dict[str, Any] | None) -> str:
    if item is None:
        return MISSING
    if "returned" not in item:
        return ""
    return f"{item['returned']}/{item['reason']}"


def table_row(label: str, article: str, by_key: dict[str, Any]) -> str:
    parts = [label, article]
    for key in ("released", "html2text", "main"):
        parts += cells(by_key.get(key))
    parts.append(returned_cell(by_key.get("main")))
    parts += cells(by_key.get("full"))
    return "| " + " | ".join(parts) + " |"


def render_table(report: dict[str, Any]) -> list[str]:
    header = (
        "| page | article | released chars | released tok | html2text chars | html2text tok "
        "| main chars | main tok | main returned/reason | full chars | full tok |"
    )
    lines = [header, "|" + "---|" * 11]
    for row in report["pages"]:
        lines.append(table_row(row["name"], "yes" if row["article"] else "no", row["conversions"]))
    lines.append(table_row("TOTAL article pages", "", report["totals"]["article"]))
    lines.append(table_row("TOTAL all pages", "", report["totals"]["all"]))
    return lines


def percent_text(value: float | None) -> str:
    return MISSING if value is None else f"{value}%"


def render_text(report: dict[str, Any]) -> str:
    lines = render_table(report)
    cut = report["main_token_reduction_percent"]
    lines.append("")
    lines.append(
        f"main cuts article-page tokens by {percent_text(cut['against_released'])} against released"
    )
    lines.append(
        f"main cuts article-page tokens by {percent_text(cut['against_html2text'])} "
        "against html2text"
    )
    lines.extend(f"note: {note}" for note in report["notes"])
    return "\n".join(lines)


# --------------------------------------------------------------------------- command line


def parse_args(argv: list[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Benchmark fetch_url conversions over the fixture pages or a URL list."
    )
    parser.add_argument("--urls", type=Path, help="text file with one URL per line")
    parser.add_argument("--json", action="store_true", help="print one JSON object")
    return parser.parse_args(argv)


def select_pages(urls_file: Path | None) -> list[Page] | None:
    if urls_file is None:
        return load_fixture_pages()
    try:
        urls = read_url_list(urls_file)
    except (OSError, UnicodeDecodeError) as exc:
        print(f"cannot read --urls file {urls_file}: {exc}", file=sys.stderr)
        return None
    return fetch_pages(urls)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    pages = select_pages(args.urls)
    if pages is None:
        return EXIT_BAD_ARGUMENT
    sys.path.insert(0, str(ROOT))
    extract = importlib.import_module(EXTRACT_MODULE)
    report = build_report(extract, pages)
    print(json.dumps(report, indent=2) if args.json else render_text(report))
    return 0


if __name__ == "__main__":
    sys.exit(main())
