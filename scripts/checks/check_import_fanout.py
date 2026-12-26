"""Fail if leaf sidecar modules reach into too many other sidecar.ai modules.

Imports from the module's own package do not count; see the note above EXEMPT. A
package ``__init__`` is checked like any module, and what it imports from other
packages counts against every module that imports from it.
"""
from __future__ import annotations

import ast
import functools
from collections.abc import Iterator
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
TARGET = ROOT / "sidecar" / "ai"
MAX_IMPORTS = 6
# Imports from the importing module's own package (the same folder, or that package's
# __init__) do not count (owner, row 263, 2026-12-20): a split along a real seam adds a
# sibling import, and counting it pushed every split over the cap. The cap measures
# reach into other packages.
EXEMPT = {
    # Composition hubs: each wires many packages by design.
    (ROOT / "sidecar" / "ai" / "container.py").resolve(),
    (ROOT / "sidecar" / "ai" / "routing" / "router.py").resolve(),
    (ROOT / "sidecar" / "ai" / "routing" / "tool_loop.py").resolve(),
    (ROOT / "sidecar" / "ai" / "mcp" / "builtin_server.py").resolve(),
    (ROOT / "sidecar" / "ai" / "tools" / "registry.py").resolve(),
    # read_file's rich-suffix dispatch leaf (W7a-S3): most of its imports are
    # function-level lazy imports of the optional-dependency inspect adapters, deferred
    # so importing filesystem tools never pulls fitz/openpyxl/defusedxml at startup and
    # so tests can monkeypatch the handler symbols on their modules.
    (ROOT / "sidecar" / "ai" / "tools" / "builtins" / "filesystem_rich.py").resolve(),
    # Re-export facade for the interruption-overlay cluster (W8-S3): import sites and
    # monkeypatch targets survive through it.
    (ROOT / "sidecar" / "ai" / "context" / "runtime_overlays.py").resolve(),
}


# Explicit, reviewed caps above six. Keep each exact.
WIRING_CAPS = {
    # Row 102 (2026-11-01): the read-only dispatch check lets a read-only command through
    # and names the refusal for any other run_command (read_only_command_grant). Security
    # edge. Measured 8 under the own-package rule (row 263).
    (ROOT / "sidecar/ai/routing/tool_call_execution.py").resolve(): 8,
}


# Concrete-edge baseline (CHK-15, 2026-10-03): modules already broader than six when the
# counter began counting each imported module. A pin may only go down; growth needs its
# own reviewed WIRING_CAPS entry. Re-measured under the own-package rule (row 263).
CONCRETE_EDGE_BASELINE = {
    (ROOT / "sidecar/ai/mcp/builtin_request_scope.py").resolve(): 9,
    (ROOT / "sidecar/ai/routing/generation_runtime.py").resolve(): 7,
    (ROOT / "sidecar/ai/routing/route_policy_runtime.py").resolve(): 8,
}


def _is_type_checking_expr(expr: ast.expr) -> bool:
    if isinstance(expr, ast.Name):
        return expr.id == "TYPE_CHECKING"
    if isinstance(expr, ast.Attribute):
        return expr.attr == "TYPE_CHECKING" and isinstance(expr.value, ast.Name)
    return False


def _iter_runtime_ast_nodes(root: ast.AST) -> Iterator[ast.AST]:
    """Yield AST nodes reachable at runtime, skipping ``if TYPE_CHECKING:`` bodies."""
    stack: list[ast.AST] = [root]
    while stack:
        current = stack.pop()
        yield current
        if isinstance(current, ast.If):
            if _is_type_checking_expr(current.test):
                stack.extend(current.orelse)
                continue
            if (
                isinstance(current.test, ast.UnaryOp)
                and isinstance(current.test.op, ast.Not)
                and _is_type_checking_expr(current.test.operand)
            ):
                stack.extend(current.body)
                continue
        stack.extend(ast.iter_child_nodes(current))


def count_internal_imports(path: Path) -> int:
    """Modules outside ``path``'s own package that it imports.

    An import from the own package's ``__init__`` is free only for what that
    ``__init__`` defines itself: the outside modules it imports count against the
    importer too, so a package ``__init__`` cannot re-export around the cap (JB-280).
    """
    outside = _outside_imports(path)
    own_init = path.parent / "__init__.py"
    if path.name != "__init__.py" and _imports_own_init(path) and own_init.is_file():
        outside |= _outside_imports(own_init)
    return len(outside)


def _imports_own_init(path: Path) -> bool:
    return ".".join(path.parent.relative_to(ROOT).parts) in _sidecar_imports(path)


def _outside_imports(path: Path) -> set[str]:
    own_package = ".".join(path.parent.relative_to(ROOT).parts)
    return {module for module in _sidecar_imports(path) if not _in_own_package(module, own_package)}


@functools.lru_cache(maxsize=None)
def _sidecar_imports(path: Path) -> frozenset[str]:
    tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    imported: set[str] = set()
    package_parts = path.parent.relative_to(ROOT).parts
    for node in _iter_runtime_ast_nodes(tree):
        if isinstance(node, ast.ImportFrom):
            if node.level:
                parts = package_parts[:len(package_parts) - node.level + 1]
                if node.module:
                    parts = (*parts, *node.module.split("."))
                module_name = ".".join(parts)
            elif node.module and node.module.startswith("sidecar.ai"):
                module_name = node.module
            else:
                continue
            base_path = ROOT.joinpath(*module_name.split("."))
            for alias in node.names:
                candidate = base_path / alias.name
                if candidate.with_suffix(".py").is_file() or (candidate / "__init__.py").is_file():
                    imported.add(f"{module_name}.{alias.name}")
                else:
                    imported.add(module_name)
        elif isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name.startswith("sidecar.ai"):
                    imported.add(alias.name)
    return frozenset(imported)


def _in_own_package(module_name: str, own_package: str) -> bool:
    """True for the package itself or a plain module directly inside it (not a subpackage)."""
    if module_name == own_package:
        return True
    parent, _, _ = module_name.rpartition(".")
    if parent != own_package:
        return False
    return not (ROOT.joinpath(*module_name.split(".")) / "__init__.py").is_file()


def main() -> int:
    _sidecar_imports.cache_clear()
    violations: list[str] = []
    for file_path in TARGET.rglob("*.py"):
        if file_path.resolve() in EXEMPT:
            continue
        import_count = count_internal_imports(file_path)
        wiring_cap = WIRING_CAPS.get(file_path.resolve(), MAX_IMPORTS)
        pin = CONCRETE_EDGE_BASELINE.get(file_path.resolve(), 0)
        if import_count > max(wiring_cap, pin):
            violations.append(
                f"{file_path.relative_to(ROOT)} imports {import_count} modules "
                "outside its own package"
            )
        elif pin > wiring_cap and import_count < pin:
            # The ratchet: a module that shed edges must not regrow to its old pin.
            violations.append(
                f"{file_path.relative_to(ROOT)} imports {import_count}, below its "
                f"CONCRETE_EDGE_BASELINE pin of {pin}; lower the pin (or drop it at "
                f"{wiring_cap} or fewer)"
            )
    for pinned, pin in CONCRETE_EDGE_BASELINE.items():
        if not pinned.is_file():
            violations.append(
                f"{pinned.relative_to(ROOT)} is pinned in CONCRETE_EDGE_BASELINE but is gone"
            )
            continue
        wiring_cap = WIRING_CAPS.get(pinned, MAX_IMPORTS)
        if pin <= wiring_cap:
            violations.append(
                f"{pinned.relative_to(ROOT)} has redundant CONCRETE_EDGE_BASELINE pin {pin} "
                f"(already covered by wiring cap {wiring_cap}); drop it from CONCRETE_EDGE_BASELINE"
            )

    if violations:
        print("FAIL: leaf import fan-out exceeded")
        for item in violations:
            print(f"  - {item}")
        return 1

    print("PASS: import fan-out check")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
