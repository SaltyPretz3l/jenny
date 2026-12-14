//! Windows kernel primitives shared by `jenny-launch`, `jenny-computer`, and `jenny-toolchain`.

use std::ffi::c_void;
use std::mem::{size_of, zeroed, ManuallyDrop};
use std::ptr::{null, null_mut};

use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, FILE_ATTRIBUTE_NORMAL, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Threading::{
    DeleteProcThreadAttributeList, GetCurrentProcess, InitializeProcThreadAttributeList,
    UpdateProcThreadAttribute, LPPROC_THREAD_ATTRIBUTE_LIST, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
};

use crate::cmdline::wide;

/// An owned Win32 kernel handle, closed exactly once when dropped.
pub struct OwnedHandle(HANDLE);

// SAFETY: a Win32 kernel handle is a process-wide token with no thread affinity; the operations
// performed through shared references (wait, read, query, assign, terminate) are thread-safe,
// and `Drop` closes the handle once because ownership is exclusive.
unsafe impl Send for OwnedHandle {}
// SAFETY: see above.
unsafe impl Sync for OwnedHandle {}

impl OwnedHandle {
    /// Take ownership of `raw`. Returns `None` for a null or invalid handle.
    pub fn from_raw(raw: HANDLE) -> Option<Self> {
        if raw.is_null() || raw == INVALID_HANDLE_VALUE {
            None
        } else {
            Some(Self(raw))
        }
    }

    pub fn raw(&self) -> HANDLE {
        self.0
    }

    /// Release ownership without closing the handle.
    pub fn into_raw(self) -> HANDLE {
        let this = ManuallyDrop::new(self);
        this.0
    }
}

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        // SAFETY: `self.0` is a valid handle owned exclusively by `self` (came from a successful
        // Win32 call and is never copied out as an owner), so closing it once cannot double-close.
        unsafe {
            CloseHandle(self.0);
        }
    }
}

/// Inheritable `SECURITY_ATTRIBUTES` with a default security descriptor.
pub fn inheritable_security_attributes() -> SECURITY_ATTRIBUTES {
    SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: null_mut(),
        bInheritHandle: 1,
    }
}

/// Open the `NUL` device as an inheritable handle with the requested access mask.
pub fn open_nul(access: u32) -> Option<OwnedHandle> {
    let name = wide("NUL");
    let attributes = inheritable_security_attributes();
    // SAFETY: `name` is a NUL-terminated UTF-16 string and `attributes` is a fully initialised
    // struct, both alive for the call; the template handle is null as the API allows.
    let raw = unsafe {
        CreateFileW(
            name.as_ptr(),
            access,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            &attributes,
            OPEN_EXISTING,
            FILE_ATTRIBUTE_NORMAL,
            null_mut(),
        )
    };
    OwnedHandle::from_raw(raw)
}

/// A process-thread attribute list that restricts handle inheritance to a specific set of handles.
pub struct HandleListAttribute {
    list: Vec<usize>,
    _handles: Vec<HANDLE>,
}

impl HandleListAttribute {
    pub fn new(mut handles: Vec<HANDLE>) -> Option<Self> {
        let mut size: usize = 0;
        // SAFETY: a null list with a valid size out pointer is the documented query for the
        // required buffer size; failure with `size` populated is expected.
        unsafe {
            InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut size);
        }
        if size == 0 {
            return None;
        }
        // `usize` storage keeps the buffer pointer-aligned.
        let mut list = vec![0usize; size.div_ceil(size_of::<usize>())];
        let pointer = list.as_mut_ptr() as LPPROC_THREAD_ATTRIBUTE_LIST;
        // SAFETY: `pointer` addresses a zeroed, aligned buffer of at least `size` bytes.
        if unsafe { InitializeProcThreadAttributeList(pointer, 1, 0, &mut size) } == 0 {
            return None;
        }
        // From here the list is initialised, so `Drop` must delete it.
        let handle_bytes = handles.len() * size_of::<HANDLE>();
        let handle_array = handles.as_mut_ptr() as *const c_void;
        let mut attribute = Self {
            list,
            _handles: handles,
        };
        // SAFETY: the list was initialised above; `handle_array` points into the Vec owned by
        // `attribute` (moving a Vec keeps its heap allocation stable); the byte size matches.
        let updated = unsafe {
            UpdateProcThreadAttribute(
                attribute.as_ptr(),
                0,
                PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
                handle_array,
                handle_bytes,
                null_mut(),
                null(),
            )
        };
        (updated != 0).then_some(attribute)
    }

    pub fn as_ptr(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        self.list.as_mut_ptr() as LPPROC_THREAD_ATTRIBUTE_LIST
    }
}

impl Drop for HandleListAttribute {
    fn drop(&mut self) {
        // SAFETY: `list` was initialised by `InitializeProcThreadAttributeList` in `new`, and
        // values that fail before initialisation are never constructed.
        unsafe { DeleteProcThreadAttributeList(self.as_ptr()) };
    }
}

/// An unnamed Win32 Job Object configured with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.
///
/// Dropping it closes the job handle, which ends every process still assigned to it.
pub struct KillOnCloseJob(OwnedHandle);

impl KillOnCloseJob {
    /// Create a new unnamed kill-on-close job. `Err` names the step that failed (`"job"` or `"job limits"`).
    pub fn create() -> Result<Self, &'static str> {
        // SAFETY: null attributes and null name create an unnamed job object.
        let raw = unsafe { CreateJobObjectW(null(), null()) };
        let handle = OwnedHandle::from_raw(raw).ok_or("job")?;

        // SAFETY: plain integers and pointers; all-zero is valid.
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: `limits` is a fully initialised struct of the class and size passed.
        let set = unsafe {
            SetInformationJobObject(
                handle.raw(),
                JobObjectExtendedLimitInformation,
                (&raw const limits).cast::<c_void>(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if set == 0 {
            return Err("job limits");
        }
        Ok(Self(handle))
    }

    pub fn raw(&self) -> HANDLE {
        self.0.raw()
    }

    /// Put an owned process handle into this job.
    pub fn assign_process(&self, process: &OwnedHandle) -> bool {
        // SAFETY: `self.0` is a valid job handle owned by `self`; `process` is a valid owned handle.
        unsafe { AssignProcessToJobObject(self.0.raw(), process.raw()) != 0 }
    }

    /// Put the current process into this job.
    pub fn assign_current_process(&self) -> bool {
        // SAFETY: `self.0` is a valid job handle owned by `self`; `GetCurrentProcess` returns a
        // valid pseudo-handle naming this process.
        unsafe { AssignProcessToJobObject(self.0.raw(), GetCurrentProcess()) != 0 }
    }

    /// Put a spawned `std::process::Child` into this job.
    pub fn assign_child(&self, child: &std::process::Child) -> bool {
        use std::os::windows::io::AsRawHandle;
        // SAFETY: `self.0` is a valid job handle owned by `self`; `child` owns a live process handle.
        unsafe { AssignProcessToJobObject(self.0.raw(), child.as_raw_handle()) != 0 }
    }

    /// End every process in this job immediately with exit code 1.
    pub fn terminate(&self) {
        // SAFETY: `self.0` is a valid job handle owned by `self`.
        unsafe {
            TerminateJobObject(self.0.raw(), 1);
        }
    }

    /// Release ownership of the underlying handle without closing it (e.g., to keep a
    /// process-lifetime containment job alive until process exit).
    pub fn into_raw(self) -> HANDLE {
        self.0.into_raw()
    }
}
