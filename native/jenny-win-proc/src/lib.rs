//! Shared Windows process helpers (`OwnedHandle`, `HandleListAttribute`, `KillOnCloseJob`,
//! `open_nul`, and pure UTF-16 command-line / environment-block builders).
//!
//! Pure UTF-16 and command-line builders compile on every platform with zero dependencies so
//! cross-platform unit tests run unchanged; Win32 OS wrappers compile only on `cfg(windows)`.

#![deny(unsafe_op_in_unsafe_fn)]
#![deny(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

pub mod cmdline;

#[cfg(windows)]
mod win;

#[cfg(windows)]
pub use win::{
    inheritable_security_attributes, open_nul, HandleListAttribute, KillOnCloseJob, OwnedHandle,
};
