//! Command line and environment block construction for `CreateProcessW`.
//!
//! Pure and platform independent. Delegates to `jenny_win_proc::cmdline`, preserving CPython 3.11
//! `subprocess.list2cmdline` and the `cmd /d /s /c <string>` verbatim quirk.

pub use jenny_win_proc::cmdline::{
    env_block_unsorted as env_block, list2cmdline, target_command_line,
};
