# `shared/` — Neutral Isomorphic JS Layer

Pure, framework-free UMD/CommonJS modules shared across Jenny's runtimes
(Desktop Electron renderer & main services, Hosted Browser client, Remote PWA,
Team server, and CLI host).

## Boundary rules (enforced by `scripts/checks/check_js_layer_boundary.py`)

- Modules in `shared/` must import **nothing** from `renderer/`, `services/`,
  `server/`, `cli/`, `electron`, or Node-only built-ins (`fs`, `path`, `os`,
  `child_process`, `http`, `https`, `net`, `tls`, `crypto`, `worker_threads`).
- Only pure standard JavaScript (ES2022) and sibling `shared/` modules are allowed.
