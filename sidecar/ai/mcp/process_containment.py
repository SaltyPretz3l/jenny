"""Process containment helpers for stdio MCP servers."""

from __future__ import annotations

import logging
import os
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any, Callable

try:  # pragma: no cover - platform dependent.
    import resource as _resource
except ImportError:  # pragma: no cover - Windows.
    _resource = None  # type: ignore[assignment]

from sidecar.ai.config import MCPServerConfig, read_environment_value
from sidecar.ai.config_parsing_mcp import mcp_env_key_rejection
from sidecar.ai.mcp.builtin_command_discovery import discover_command_directories
from sidecar.ai.tools.builtins.executable_lookup import which_on_explicit_path
from sidecar.ai.tools.builtins.python_runtime.job_object import JobObject
from sidecar.ai.tools.catalog import BUILTIN_MCP_SERVER_NAME
from sidecar.runtime.diagnostics import log_event

_CPU_SAMPLE_INTERVAL_SECONDS = 1.0
_CPU_SATURATION_RATIO = 0.9
_PROCESS_EXIT_TIMEOUT_SECONDS = 1.5
_ENV_PASSTHROUGH_KEYS = (
    # The builtin server resolves its operation-ledger root from this override
    # when started without a ledger argument (hermetic test roots).
    "JENNY_OPERATION_LEDGER_ROOT",
    # PDF OCR switches, language-data override, the dev-only OCR/media site root,
    # and the optional PDF add-on root used by the builtin server.
    "JENNY_ENABLE_PDF_OCR",
    "JENNY_ENABLE_PDF_OCR_RAPID",
    # Kill switch for the shell tools' workspace_changed probe (TR-015).
    "JENNY_ENABLE_SHELL_CHANGE_EVIDENCE",
    # Kill switch for the native owned-process launcher; the builtin server resolves it.
    "JENNY_ENABLE_NATIVE_LAUNCHER",
    "JENNY_PDF_OCR_SITE_DIR",
    "JENNY_SIDECAR_MEDIA_SITE_DIR",
    "JENNY_SIDECAR_PDF_ADDON_DIR",
    "JENNY_TESSDATA_DIR",
    # The profile log folder Electron sets (row 216), so builtin-tools.log follows sidecar.log.
    "JENNY_SIDECAR_LOG_DIR",
    "TESSDATA_PREFIX",
    "SYSTEMROOT",
    "COMSPEC",
    "PATHEXT",
    "TEMP",
    "TMP",
    "TMPDIR",
    "APPDATA",
    "LOCALAPPDATA",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "HOME",
    "USER",
    "LOGNAME",
    # Non-secret Windows machine facts. The VS Setup API (CMake's Visual Studio
    # generators, vswhere) reads its instance store under ProgramData; MSBuild
    # and native toolchains read the rest.
    "PROGRAMDATA",
    "ALLUSERSPROFILE",
    "WINDIR",
    "SYSTEMDRIVE",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "PROGRAMW6432",
    "COMMONPROGRAMFILES",
    "COMMONPROGRAMFILES(X86)",
    "COMMONPROGRAMW6432",
    "PUBLIC",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "PROCESSOR_IDENTIFIER",
    "PROCESSOR_LEVEL",
    "PROCESSOR_REVISION",
    "OS",
    "COMPUTERNAME",
    "USERNAME",
    "USERDOMAIN",
    "XDG_RUNTIME_DIR",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "LANG",
    "LC_ALL",
)
# LD_LIBRARY_PATH stays excluded so MCP children cannot inherit frozen libraries.
_POSIX_DEFAULT_PATH_SEGMENTS = ("/usr/local/bin", "/usr/bin", "/bin")


def _is_windows() -> bool:
    return os.name == "nt"


def _is_posix() -> bool:
    return os.name == "posix"


def _repo_root() -> Path:
    return Path(__file__).resolve().parents[3]


def _resolve_command_path(command: str) -> Path | None:
    token = str(command or "").strip()
    if not token:
        return None
    path = Path(token).expanduser()
    if not path.is_absolute():
        return None
    try:
        return path.resolve(strict=False)
    except OSError:
        return path.absolute()


def _bare_command_on_path(command: str) -> str | None:
    """A bare command name found on PATH, never in the cwd (security review 2026-10-25 item 8).

    Windows CreateProcess appends only ``.exe`` to a bare name and searches the
    parent's cwd first; keep the ``.exe`` rule (a bare ``npx`` must not start
    running ``npx.cmd`` through cmd.exe) and drop the cwd.
    """
    token = str(command or "").strip()
    if not token or _command_has_path_separator(token):
        return None
    if _is_windows() and not Path(token).suffix:
        token += ".exe"
    search_paths = [
        item
        for item in (
            read_environment_value("PATH"),
            os.pathsep.join(_default_path_segments()),
        )
        if item
    ]
    for search_path in dict.fromkeys(search_paths):
        discovered = which_on_explicit_path(token, path=search_path)
        if discovered is not None:
            return discovered
    return None


def _resolve_command_for_env(command: str) -> Path | None:
    resolved = _resolve_command_path(command)
    if resolved is not None:
        return resolved
    discovered = _bare_command_on_path(command)
    return _resolve_command_path(discovered) if discovered is not None else None


def _command_has_path_separator(command: str) -> bool:
    return "/" in command or "\\" in command


def _base_working_directory(
    config: MCPServerConfig,
    *,
    command_path: Path | None,
) -> Path:
    if config.name == BUILTIN_MCP_SERVER_NAME and not getattr(sys, "frozen", False):
        return _repo_root()
    if command_path is not None:
        return command_path.parent
    return Path.cwd()


def _default_path_segments() -> tuple[str, ...]:
    if _is_windows():
        system_root = read_environment_value("SYSTEMROOT")
        if system_root:
            return (os.path.join(system_root, "System32"), system_root)
        return ()
    return _POSIX_DEFAULT_PATH_SEGMENTS


def _is_desktop_builtin(config: MCPServerConfig) -> bool:
    if config.name != BUILTIN_MCP_SERVER_NAME:
        return False
    args = config.args
    if any(arg.startswith("--host-mode=") and arg != "--host-mode=desktop" for arg in args):
        return False
    if "--host-mode" in args:
        index = args.index("--host-mode")
        return index + 1 < len(args) and args[index + 1] == "desktop"
    return True


def _optional_builtin_tool_path_segments(
    config: MCPServerConfig, command_path: Path | None = None,
) -> list[str]:
    if not _is_desktop_builtin(config):
        return []
    return discover_command_directories(
        parent_path=read_environment_value("PATH"), windows=_is_windows(),
        read_env=read_environment_value,
        excluded_directories=(command_path.parent,) if command_path is not None
        and (command_path.parent.parent / "pyvenv.cfg").is_file() else (),
    )


def _minimal_path(config: MCPServerConfig, command_path: Path | None) -> str:
    segments: list[str] = []
    if _is_desktop_builtin(config):
        # The server is launched by absolute path; its private runtime is not
        # the selected project's command environment.
        segments.extend(_optional_builtin_tool_path_segments(config, command_path))
    elif command_path is not None:
        segments.append(str(command_path.parent))
    segments.extend(_default_path_segments())
    return os.pathsep.join(dict.fromkeys(segments))


def _minimal_env(
    config: MCPServerConfig,
    *,
    command_path: Path | None,
) -> dict[str, str]:
    env = {
        "PATH": _minimal_path(config, command_path),
        "PYTHONIOENCODING": "utf-8",
        "PYTHONUNBUFFERED": "1",
    }
    for key in _ENV_PASSTHROUGH_KEYS:
        value = read_environment_value(key)
        if value:
            env[key] = value
    if config.memory_limit_mb is not None:
        # OpenBLAS reserves one large buffer per core when numpy loads it;
        # under the job memory cap that allocation fails and numpy cannot
        # import at all. One BLAS thread keeps the OCR stack loadable.
        env["OPENBLAS_NUM_THREADS"] = "1"
    # Row env is add-only after the scrub; the reserved rule is re-checked here
    # so a config built outside the parser still cannot steer PATH or loaders.
    for key, value in config.env:
        if key not in env and mcp_env_key_rejection(key) is None:
            env[key] = value
    return env


def _set_resource_limit(resource_module: Any, resource_key: Any, value: int) -> None:
    if resource_key is None:
        return
    getrlimit = getattr(resource_module, "getrlimit", None)
    setrlimit = getattr(resource_module, "setrlimit", None)
    if not callable(getrlimit) or not callable(setrlimit):
        return
    soft, hard = getrlimit(resource_key)
    infinity = getattr(resource_module, "RLIM_INFINITY", -1)
    hard_limit = value if hard == infinity else min(int(hard), value)
    soft_limit = value if soft == infinity else min(int(soft), value)
    if value <= 0:
        limit = 0
        hard_limit = 0
    else:
        limit = max(1, min(soft_limit, hard_limit))
    setrlimit(resource_key, (limit, hard_limit))


def _posix_preexec_fn(
    *,
    memory_limit_mb: int | None,
    max_open_files: int,
) -> Callable[[], None]:
    memory_bytes = None if memory_limit_mb is None else max(1, int(memory_limit_mb)) * 1024 * 1024
    open_files = max(1, int(max_open_files))

    def _apply_limits() -> None:  # pragma: no cover - runs in forked child
        if _resource is not None:
            if memory_bytes is not None:
                _set_resource_limit(_resource, getattr(_resource, "RLIMIT_AS", None), memory_bytes)
            _set_resource_limit(_resource, getattr(_resource, "RLIMIT_NOFILE", None), open_files)
            _set_resource_limit(_resource, getattr(_resource, "RLIMIT_CORE", None), 0)
        setsid = getattr(os, "setsid", None)
        if callable(setsid):
            setsid()

    return _apply_limits


def _read_posix_process_cpu_seconds(pid: int) -> float | None:
    if not _is_posix():
        return None
    try:
        stat_text = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8")
        closing_paren = stat_text.rfind(")")
        if closing_paren < 0:
            return None
        stat_parts = stat_text[closing_paren + 2 :].split()
        sysconf = getattr(os, "sysconf", None)
        if not callable(sysconf):
            return None
        ticks = sysconf("SC_CLK_TCK")
        if not isinstance(ticks, int) or ticks <= 0:
            return None
        user_ticks = int(stat_parts[11])
        system_ticks = int(stat_parts[12])
    except (OSError, ValueError, IndexError):
        return None
    return (user_ticks + system_ticks) / ticks


class MCPProcessContainment:
    """Build and manage OS-level containment for one MCP stdio process."""

    def __init__(self, config: MCPServerConfig) -> None:
        self._config = config
        self._job: JobObject | None = None
        self._process_group_id: int | None = None
        self._cpu_stop = threading.Event()
        self._cpu_thread: threading.Thread | None = None

    def spawn_command(self) -> str:
        """The executable to spawn; on Windows a bare name is resolved on PATH only."""
        command = str(self._config.command or "").strip()
        if not _is_windows() or _command_has_path_separator(command):
            return command
        discovered = _bare_command_on_path(command)
        if discovered is None:
            raise FileNotFoundError(f"'{command}' was not found on PATH")
        return discovered

    def popen_kwargs(self) -> dict[str, Any]:
        command_path = _resolve_command_for_env(str(self._config.command or ""))
        kwargs: dict[str, Any] = {
            "cwd": str(_base_working_directory(self._config, command_path=command_path)),
            "env": _minimal_env(self._config, command_path=command_path),
        }
        if _is_windows():
            kwargs["creationflags"] = int(getattr(subprocess, "CREATE_SUSPENDED", 0x00000004))
        else:
            kwargs["preexec_fn"] = _posix_preexec_fn(
                memory_limit_mb=self._config.memory_limit_mb,
                max_open_files=self._config.max_open_files,
            )
        return kwargs

    def after_spawn(self, process: subprocess.Popen[str]) -> None:
        if not _is_windows():
            self._process_group_id = int(process.pid)
            return
        job = JobObject(
            memory_limit_mb=self._config.memory_limit_mb,
            max_processes=self._config.max_processes,
        )
        job.__enter__()
        try:
            job.assign(process)
            job.resume(process)
        except Exception:
            job.close()
            raise
        self._job = job

    def start_cpu_watchdog(
        self,
        *,
        logger: logging.Logger,
        process: subprocess.Popen[str],
    ) -> None:
        if self._cpu_thread is not None:
            return
        if not _is_posix() or _read_posix_process_cpu_seconds(int(process.pid)) is None:
            return
        self._cpu_thread = threading.Thread(
            target=self._watch_cpu_usage,
            args=(logger, process),
            name=f"mcp-cpu-watch-{self._config.name}",
            daemon=True,
        )
        self._cpu_thread.start()

    def terminate(self, process: subprocess.Popen[str]) -> None:
        self._cpu_stop.set()
        if self._job is not None:
            self._job.close()
            self._job = None
        if _is_posix() and self._process_group_id is not None:
            self._terminate_posix_group(process)
            return
        if process.poll() is None:
            self._terminate_process(process)

    def close(self) -> None:
        self._cpu_stop.set()
        if self._job is not None:
            self._job.close()
            self._job = None

    def _terminate_posix_group(self, process: subprocess.Popen[str]) -> None:
        if self._signal_posix_group(process, signal.SIGTERM):
            return
        if self._signal_posix_group(process, getattr(signal, "SIGKILL", signal.SIGTERM)):
            return
        self._terminate_process(process)

    def _terminate_process(self, process: subprocess.Popen[str]) -> None:
        for stop_process in (process.terminate, process.kill):
            try:
                stop_process()
                process.wait(timeout=_PROCESS_EXIT_TIMEOUT_SECONDS)
                return
            except Exception:  # noqa: BLE001  # teardown
                continue

    def _signal_posix_group(self, process: subprocess.Popen[str], sig: int) -> bool:
        killpg = getattr(os, "killpg", None)
        if not callable(killpg):
            return False
        group_id = self._process_group_id
        if group_id is None:
            return False
        deadline = time.monotonic() + _PROCESS_EXIT_TIMEOUT_SECONDS
        try:
            killpg(group_id, sig)
            while True:
                process.poll()  # Reap the leader; group existence is checked independently.
                killpg(group_id, 0)
                if time.monotonic() >= deadline:
                    return False
                time.sleep(0.01)
        except ProcessLookupError:
            self._process_group_id = None
            return True
        except OSError:
            return False

    def _watch_cpu_usage(
        self,
        logger: logging.Logger,
        process: subprocess.Popen[str],
    ) -> None:
        warning_seconds = max(1.0, float(self._config.cpu_warning_seconds))
        previous_wall = time.monotonic()
        previous_cpu = _read_posix_process_cpu_seconds(int(process.pid))
        saturated_seconds = 0.0
        warned = False
        while not self._cpu_stop.wait(_CPU_SAMPLE_INTERVAL_SECONDS):
            if process.poll() is not None:
                return
            current_cpu = _read_posix_process_cpu_seconds(int(process.pid))
            if previous_cpu is None or current_cpu is None:
                return
            current_wall = time.monotonic()
            wall_delta = max(0.0, current_wall - previous_wall)
            cpu_delta = max(0.0, current_cpu - previous_cpu)
            if wall_delta > 0 and cpu_delta / wall_delta >= _CPU_SATURATION_RATIO:
                saturated_seconds += wall_delta
            else:
                saturated_seconds = 0.0
            if saturated_seconds >= warning_seconds and not warned:
                warned = True
                log_event(
                    logger,
                    logging.WARNING,
                    component="ai.mcp.process_containment",
                    event="ai.mcp.cpu_saturated",
                    message=f"MCP server CPU saturation warning: {self._config.name}",
                    status="degraded",
                    data={"server": self._config.name},
                )
            previous_wall = current_wall
            previous_cpu = current_cpu
