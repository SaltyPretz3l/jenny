from __future__ import annotations

import hashlib
import os
import sys
import time
import zipfile
from pathlib import Path
from typing import Any

import pytest

import sidecar.ai.semantic.extract as extract_module
from sidecar.ai.semantic import pdf_worker
from sidecar.ai.semantic.extract import extract_document
from sidecar.ai.tools.workspace import WorkspaceGuard
from tests.sidecar._platform_skips import make_dir_link, requires_file_symlinks

_DOCX_XML = (
    '<?xml version="1.0" encoding="UTF-8"?>'
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    "<w:body><w:p><w:r><w:t>Hello </w:t></w:r><w:r><w:t>world</w:t></w:r></w:p>"
    "<w:p></w:p><w:p><w:r><w:t>Second paragraph</w:t></w:r></w:p></w:body></w:document>"
)


@pytest.fixture
def root(tmp_path: Path) -> Path:
    path = tmp_path / "root"
    path.mkdir()
    return path


def test_text_files_yield_line_sections_and_raw_sha(root: Path) -> None:
    raw = b"first\n\nthird \xff\n"
    path = root / "notes.md"
    path.write_bytes(raw)

    result = extract_document(path, WorkspaceGuard(str(root)))

    assert result.status == "ok"
    assert result.sections == [("L1-1", "first"), ("L2-2", ""), ("L3-3", "third �")]
    assert result.sha256 == hashlib.sha256(raw).hexdigest()


def test_binary_oversize_and_unsupported_are_skipped(
    root: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    guard = WorkspaceGuard(str(root))
    (root / "blob.txt").write_bytes(b"abc\x00def")
    (root / "big.md").write_text("y" * 64, encoding="utf-8")
    (root / "image.png").write_bytes(b"\x89PNG")
    monkeypatch.setattr(extract_module, "MAX_TEXT_FILE_BYTES", 32)

    assert extract_document(root / "blob.txt", guard).reason == "binary"
    assert extract_document(root / "big.md", guard).reason == "too_large"
    unsupported = extract_document(root / "image.png", guard)
    assert (unsupported.status, unsupported.reason) == ("skipped", "unsupported_type")


def test_paths_outside_the_root_are_never_read(root: Path, tmp_path: Path) -> None:
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.md").write_text("secret", encoding="utf-8")
    guard = WorkspaceGuard(str(root))

    assert extract_document(outside / "secret.md", guard).reason == "outside_root"
    make_dir_link(root / "junction", outside)

    result = extract_document(root / "junction" / "secret.md", guard)

    assert (result.status, result.reason) == ("skipped", "outside_root")
    assert result.sections == []


@requires_file_symlinks()
def test_file_links_outside_the_root_are_never_read(root: Path, tmp_path: Path) -> None:
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.md").write_text("secret", encoding="utf-8")
    guard = WorkspaceGuard(str(root))
    os.symlink(outside / "secret.md", root / "link.md")

    result = extract_document(root / "link.md", guard)

    assert (result.status, result.reason) == ("skipped", "outside_root")
    assert result.sections == []


class _SwapAfterValidation(WorkspaceGuard):
    """Replaces ``sub`` with a link outside the root right after a path is validated."""

    def __init__(self, root: Path, outside: Path) -> None:
        super().__init__(str(root))
        self._sub, self._outside, self.swapped = root / "sub", outside, False

    def ensure_within_root(self, resolved_path: Path) -> Path:
        resolved = super().ensure_within_root(resolved_path)
        if not self.swapped:
            self._sub.rename(self._sub.with_name("sub-original"))
            make_dir_link(self._sub, self._outside)
            self.swapped = True
        return resolved


@pytest.mark.parametrize("name", ["notes.md", "doc.docx"])
def test_a_child_swapped_for_an_outside_link_after_validation_is_never_read(
    root: Path, tmp_path: Path, name: str
) -> None:
    outside = tmp_path / "outside"
    outside.mkdir()
    (root / "sub").mkdir()
    for folder, text in ((root / "sub", "inside words"), (outside, "outside secret")):
        if name.endswith(".docx"):
            with zipfile.ZipFile(folder / name, "w") as archive:
                archive.writestr("word/document.xml", _DOCX_XML.replace("Second paragraph", text))
        else:
            (folder / name).write_text(text, encoding="utf-8")
    guard = _SwapAfterValidation(root, outside)

    result = extract_document(root / "sub" / name, guard)

    assert guard.swapped
    assert (result.status, result.reason) == ("skipped", "outside_root")
    assert result.sections == []
    assert result.sha256 is None
    assert "outside secret" not in repr(result)


def test_a_docx_part_packed_with_bzip2_or_lzma_is_not_inflated(root: Path) -> None:
    """JB-461: zipfile bounds one read only for stored and deflated parts."""
    for method in (zipfile.ZIP_BZIP2, zipfile.ZIP_LZMA):
        path = root / "doc.docx"
        with zipfile.ZipFile(path, "w", method) as archive:
            archive.writestr("word/document.xml", _DOCX_XML)
        result = extract_document(path, WorkspaceGuard(str(root)))
        assert (result.status, result.reason) == ("failed", "docx_unreadable")


def test_docx_paragraphs_and_malformed_docx(root: Path) -> None:
    good = root / "doc.docx"
    with zipfile.ZipFile(good, "w") as archive:
        archive.writestr("word/document.xml", _DOCX_XML)
    bad = root / "bad.docx"
    bad.write_bytes(b"not a zip")
    guard = WorkspaceGuard(str(root))

    result = extract_document(good, guard)

    assert result.status == "ok"
    assert result.sections == [("para1", "Hello world"), ("para2", "Second paragraph")]
    broken = extract_document(bad, guard)
    assert (broken.status, broken.reason) == ("failed", "docx_unreadable")


def test_docx_xml_size_cap(root: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = root / "doc.docx"
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("word/document.xml", _DOCX_XML)
    monkeypatch.setattr(extract_module, "MAX_DOCX_XML_BYTES", 10)

    assert extract_document(path, WorkspaceGuard(str(root))).reason == "too_large"


def _never(*_args: object, **_kwargs: object) -> None:
    pytest.fail("must not be called")


def test_pdf_without_the_addon_is_skipped(root: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    (root / "paper.pdf").write_bytes(b"%PDF-1.4\n")
    monkeypatch.setattr(extract_module, "_pdf_addon_present", lambda: False)
    monkeypatch.setattr(pdf_worker.subprocess, "Popen", _never)

    result = extract_document(root / "paper.pdf", WorkspaceGuard(str(root)))

    assert (result.status, result.reason) == ("skipped", "pdf_addon_missing")


def test_pdf_pages_and_needs_ocr(root: Path) -> None:
    import fitz

    text_pdf = fitz.open()
    text_pdf.new_page()
    page = text_pdf.new_page()
    page.insert_text((72, 72), "Orbital mechanics notes")
    text_pdf.save(str(root / "text.pdf"))
    text_pdf.close()
    blank = fitz.open()
    blank.new_page()
    blank.save(str(root / "scan.pdf"))
    blank.close()
    guard = WorkspaceGuard(str(root))

    result = extract_document(root / "text.pdf", guard)
    scanned = extract_document(root / "scan.pdf", guard)

    assert result.status == "ok"
    assert [locator for locator, _text in result.sections] == ["p2"]
    assert "Orbital mechanics" in result.sections[0][1]
    assert (scanned.status, scanned.reason) == ("skipped", "needs_ocr")


class _FakePage:
    def __init__(self, text: str, clock: list[float]) -> None:
        self._text = text
        self._clock = clock

    def get_text(self, _mode: str) -> str:
        self._clock[0] += 1.0  # each page takes a second
        return self._text


class _FakePdf:
    needs_pass = False

    def __init__(self, pages: int, text: str, clock: list[float]) -> None:
        self._pages = [_FakePage(text, clock) for _ in range(pages)]

    def __len__(self) -> int:
        return len(self._pages)

    def __getitem__(self, index: int) -> _FakePage:
        return self._pages[index]

    def close(self) -> None:
        pass


def test_pdf_extraction_stops_at_its_time_and_text_bounds(
    root: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (root / "long.pdf").write_bytes(b"%PDF-1.4\n")
    clock = [0.0]
    monkeypatch.setattr(extract_module, "_extract_pdf", extract_module._parse_pdf)
    monkeypatch.setattr(extract_module.time, "monotonic", lambda: clock[0])
    pdf = _FakePdf(50, "slow page text", clock)
    monkeypatch.setattr(
        extract_module, "_load_fitz",
        lambda: type("Fitz", (), {"open": staticmethod(lambda *_a, **_kw: pdf)}),
    )
    result = extract_document(root / "long.pdf", WorkspaceGuard(str(root)))
    assert result.status == "ok"
    assert len(result.sections) == extract_module.MAX_PDF_EXTRACT_SECONDS, "pages read so far are kept"

    clock[0] = 0.0
    monkeypatch.setattr(extract_module, "MAX_PDF_TEXT_CHARS", 30)
    capped = extract_document(root / "long.pdf", WorkspaceGuard(str(root)))
    assert len(capped.sections) == 3


def test_malformed_pdf_diagnostics_cannot_corrupt_protocol_stdout():
    import subprocess

    fixture = Path(__file__).resolve().parents[3] / "fixtures/documents/malformed.pdf"
    script = (
        "import json,sys; from pathlib import Path; "
        "from sidecar.ai.semantic.extract import extract_document; "
        "from sidecar.ai.tools.workspace import WorkspaceGuard; "
        f"p=Path({str(fixture)!r}); "
        "r=extract_document(p,WorkspaceGuard(str(p.parent))); "
        "sys.stdout.write(json.dumps({'status':r.status,'reason':r.reason}))"
    )
    result = subprocess.run([sys.executable, "-c", script], capture_output=True,
                            text=True, encoding="utf-8", timeout=15, check=True)
    # Parsing the complete stream fails if native diagnostic prose precedes it.
    import json
    payload = json.loads(result.stdout)
    assert payload == {"status": "skipped", "reason": "needs_ocr"}
    assert "MuPDF" in result.stderr


def _write_pdf(path: Path, kind: str) -> None:
    import fitz

    if kind == "damaged":
        path.write_bytes(b"%PDF-1.4 broken")
        return
    document = fitz.open()
    page = document.new_page()
    if kind != "blank":
        page.insert_text((72, 72), "Orbital mechanics notes, caf\u00e9")
    if kind == "encrypted":
        document.save(str(path), encryption=fitz.PDF_ENCRYPT_AES_256,
                      owner_pw="owner", user_pw="user")
    else:
        document.save(str(path))
    document.close()


@pytest.mark.parametrize("kind", ["text", "blank", "encrypted", "damaged"])
def test_the_child_answers_as_an_in_process_parse_would(root: Path, kind: str) -> None:
    path = root / "doc.pdf"
    _write_pdf(path, kind)

    isolated = extract_document(path, WorkspaceGuard(str(root)))
    in_process = extract_module._parse_pdf(path.read_bytes())

    expected = {"text": None, "blank": "needs_ocr", "encrypted": "pdf_encrypted",
                "damaged": "pdf_unreadable"}
    assert isolated.reason == expected[kind]
    assert (isolated.status, isolated.reason, isolated.sections, isolated.sha256) == (
        in_process.status, in_process.reason, in_process.sections, in_process.sha256)
    if in_process.extraction is not None:
        assert isolated.extraction == in_process.extraction
    else:
        assert isolated.extraction["reason"] == isolated.reason


@pytest.mark.parametrize(("body", "reason"), [
    ("time.sleep(30)", "pdf_timeout"),
    ("os.abort()", "pdf_unreadable"),
], ids=["hang", "native_crash"])
def test_a_parser_that_hangs_or_crashes_fails_only_that_document(
    root: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, body: str, reason: str
) -> None:
    # A stand-in ``fitz`` ahead of the real one, so the real child runs it.
    fake = tmp_path / "fake"
    fake.mkdir()
    (fake / "fitz.py").write_text(
        "import os, time\n"
        "def set_messages(**_kw): pass\n"
        "def set_log(**_kw): pass\n"
        f"def open(**_kw): {body}\n", encoding="utf-8")
    monkeypatch.setenv("PYTHONPATH", str(fake))
    monkeypatch.setattr(pdf_worker, "PDF_CHILD_TIMEOUT_SECONDS", 5.0)
    (root / "crafted.pdf").write_bytes(b"%PDF-1.4\n")
    started = time.monotonic()

    result = extract_document(root / "crafted.pdf", WorkspaceGuard(str(root)))

    assert time.monotonic() - started < 20
    assert (result.status, result.reason, result.sections) == ("failed", reason, [])
    assert result.sha256 == hashlib.sha256(b"%PDF-1.4\n").hexdigest()
    assert result.extraction is not None and result.extraction["reason"] == reason


@pytest.mark.parametrize(("script", "reason"), [
    ("import time; time.sleep(30)", "pdf_timeout"),
    ("import sys; sys.exit(3)", "pdf_unreadable"),
    ("print('{\"status\": \"ok\"}')", "pdf_unreadable"),
    ("print('not json')", "pdf_unreadable"),
    ("import json,sys; sys.stdin.buffer.read(); print(json.dumps(dict(status='ok',"
     "reason=None, sections=[['p1', 'x' * 5000]], extraction=None)))", "pdf_unreadable"),
    ("import json,sys; print(json.dumps(dict(status='ok', reason=None, sections=[],"
     "extraction=None))); sys.exit(1)", "pdf_unreadable"),
], ids=["hang_without_reading", "exit_code", "missing_fields", "not_json", "oversized",
        "answer_then_failure"])
def test_a_child_without_a_clean_bounded_answer_fails_the_document(
    root: Path, monkeypatch: pytest.MonkeyPatch, script: str, reason: str
) -> None:
    monkeypatch.setattr(pdf_worker, "_pdf_worker_command", lambda: [sys.executable, "-c", script])
    monkeypatch.setattr(pdf_worker, "PDF_CHILD_TIMEOUT_SECONDS", 5.0)
    monkeypatch.setattr(pdf_worker, "MAX_PDF_ANSWER_BYTES", 1000)
    # Larger than a pipe buffer: the parent's write must not outlast the child.
    (root / "big.pdf").write_bytes(b"%PDF-1.4\n" + b"0" * (4 * 1024 * 1024))

    result = extract_document(root / "big.pdf", WorkspaceGuard(str(root)))

    assert (result.status, result.reason) == ("failed", reason)


def test_a_timer_that_fires_as_the_child_ends_keeps_its_answer(monkeypatch: pytest.MonkeyPatch) -> None:
    """JB-615: the answer was whole, so the document is not reported as timed out."""
    class LateTimer:
        ident = 1
        daemon = False

        def __init__(self, _seconds: float, expire: Any) -> None:
            self.expire = expire

        def start(self) -> None: ...
        def join(self) -> None: ...

        def cancel(self) -> None:
            self.expire()

    monkeypatch.setattr(pdf_worker.threading, "Timer", LateTimer)
    whole = "import json,sys; sys.stdin.buffer.read(); print(json.dumps(dict(status='ok',reason=None,sections=[['p1','x']],extraction=None)))"
    for script, reason in ((whole, None), ("import sys; sys.stdin.buffer.read(); print('{\"status\": ')", "pdf_timeout")):
        monkeypatch.setattr(pdf_worker, "_pdf_worker_command", lambda script=script: [sys.executable, "-c", script])
        assert pdf_worker.extract_pdf_isolated(b"%PDF-1.4").reason == reason


def test_a_child_that_cannot_start_never_parses_in_process(
    root: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(
        pdf_worker, "_pdf_worker_command", lambda: [str(root / "no-such-program")])
    monkeypatch.setattr(extract_module, "_load_fitz", _never)
    (root / "paper.pdf").write_bytes(b"%PDF-1.4\n")

    result = extract_document(root / "paper.pdf", WorkspaceGuard(str(root)))

    assert (result.status, result.reason) == ("failed", "pdf_worker_unavailable")
