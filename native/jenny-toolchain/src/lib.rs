//! Jenny's Workspace IDE toolchain helper (row 224, plan
//! `docs/plans/WORKSPACE_IDE_TOOLCHAINS_2026-12-07.md`, section 4a).
//!
//! One standalone process per app. Electron main talks to it over standard input and
//! output with one JSON object per line ([`protocol`]); nothing is written to standard
//! error. The helper exits when its standard input closes, and on Windows it puts itself
//! (and so every process it later starts) in a kill-on-close Job Object ([`containment`]).
//!
//! Implemented methods: `ping`, `shutdown`, `env.capture` for `.env` files and for setup
//! scripts ([`env_capture`]), `targets.discover` for build, run and test targets and
//! `cmake.query`, which leaves the CMake File API query file in a build folder
//! ([`targets`]), `lsp.open`, `lsp.send` and `lsp.close`, which start, feed and end a
//! language server ([`lsp`]), and `dap.start`, `dap.send` and `dap.stop`, which do the same
//! for a debug session ([`dap`]), and `devcontainer.read`, `devcontainer.up`,
//! `devcontainer.exec` and `devcontainer.down`, which read a project's dev container
//! configuration and drive the owner's own `devcontainer` CLI and `docker` ([`devcontainer`]).
//! A method the plan names for a later slice is registered and answers `not_implemented`
//! until its slice lands.

pub mod containment;
pub mod dap;
pub mod devcontainer;
pub mod dispatch;
pub mod dotenv;
pub mod env_capture;
pub mod jsonc;
pub mod lsp;
pub mod paths;
pub mod protocol;
pub mod sha256;
pub mod targets;

/// The wire protocol version carried as `v` in every frame.
pub const PROTOCOL: u64 = 1;

/// The crate version, reported by `ping` and the `ready` event.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// The one line `--version` prints.
pub const VERSION_LINE: &str = "jenny-toolchain protocol 1";
