"""Which file paths the semantic catalog chunks as code (shared by chunker and store)."""

from __future__ import annotations

import posixpath

CODE_SUFFIXES = frozenset({
    ".py", ".pyi", ".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".rs", ".go", ".java",
    ".kt", ".kts", ".cs", ".c", ".h", ".cc", ".cpp", ".hpp", ".swift", ".rb", ".php",
    ".scala", ".lua", ".sh", ".ps1",
})


def is_code_path(path: str) -> bool:
    """True when ``path`` ends in a source-code suffix (case-insensitive)."""
    return posixpath.splitext(path.replace("\\", "/"))[1].lower() in CODE_SUFFIXES
