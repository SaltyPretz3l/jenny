//! Owned Win32 handles and the three standard handles for the target.

use std::ptr::{null, null_mut};

use windows_sys::Win32::Foundation::{
    DuplicateHandle, DUPLICATE_SAME_ACCESS, GENERIC_READ, GENERIC_WRITE, HANDLE,
    INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::System::Console::{GetStdHandle, STD_ERROR_HANDLE, STD_OUTPUT_HANDLE};
use windows_sys::Win32::System::Pipes::CreatePipe;
use windows_sys::Win32::System::Threading::GetCurrentProcess;

pub use jenny_win_proc::OwnedHandle;

/// Duplicate `source` into this process as an inheritable handle.
fn duplicate_inheritable(source: HANDLE) -> Option<OwnedHandle> {
    let mut duplicate: HANDLE = null_mut();
    // SAFETY: `GetCurrentProcess` returns a pseudo handle that is always
    // valid; `duplicate` is a valid out pointer; a bad `source` makes the
    // call fail with an error code rather than cause undefined behaviour.
    let ok = unsafe {
        DuplicateHandle(
            GetCurrentProcess(),
            source,
            GetCurrentProcess(),
            &mut duplicate,
            0,
            1,
            DUPLICATE_SAME_ACCESS,
        )
    };
    if ok == 0 {
        return None;
    }
    OwnedHandle::from_raw(duplicate)
}

/// Open the `NUL` device with an inheritable read/write handle.
pub fn open_nul() -> Option<OwnedHandle> {
    jenny_win_proc::open_nul(GENERIC_READ | GENERIC_WRITE)
}

/// An inheritable duplicate of one of this process's own standard output
/// handles, or `NUL` when there is none that can be duplicated.
fn std_output_or_nul(id: u32) -> Option<OwnedHandle> {
    // SAFETY: `GetStdHandle` takes a plain constant and has no pointer
    // arguments; it returns null or an invalid value when nothing is set.
    let own = unsafe { GetStdHandle(id) };
    if own.is_null() || own == INVALID_HANDLE_VALUE {
        return open_nul();
    }
    duplicate_inheritable(own).or_else(open_nul)
}

/// The target's stdout and stderr: inheritable copies of ours, or `NUL`.
pub fn target_outputs() -> Option<(OwnedHandle, OwnedHandle)> {
    Some((
        std_output_or_nul(STD_OUTPUT_HANDLE)?,
        std_output_or_nul(STD_ERROR_HANDLE)?,
    ))
}

/// A new anonymous pipe: `(read end for the target, write end for us)`. The
/// read end is inheritable; the write end is not.
pub fn input_pipe() -> Option<(OwnedHandle, OwnedHandle)> {
    let mut read: HANDLE = null_mut();
    let mut write: HANDLE = null_mut();
    // SAFETY: both out pointers are valid for the call; the security
    // attributes pointer is null, which makes both ends non-inheritable.
    let ok = unsafe { CreatePipe(&mut read, &mut write, null(), 0) };
    if ok == 0 {
        return None;
    }
    let read = OwnedHandle::from_raw(read);
    let write = OwnedHandle::from_raw(write);
    let (read, write) = (read?, write?);
    let inheritable_read = duplicate_inheritable(read.raw())?;
    Some((inheritable_read, write))
}
