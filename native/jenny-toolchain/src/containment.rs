//! On Windows the helper joins a Job Object with kill-on-close at start. Every process it
//! later starts inherits the job, so when the helper ends for any reason, including a
//! crash or a kill, the job's last handle closes and Windows ends all of them. On other
//! platforms each child is started in its own process group by the slice that starts it.

#[cfg(windows)]
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
#[cfg(windows)]
use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;

/// A new unnamed job whose processes all end when its last handle closes.
#[cfg(windows)]
fn kill_on_close_job() -> Option<HANDLE> {
    use std::ffi::c_void;
    use std::mem::{size_of, zeroed};
    use std::ptr::null;

    use windows_sys::Win32::System::JobObjects::{
        CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    // SAFETY: null attributes and a null name create an unnamed job.
    let job = unsafe { CreateJobObjectW(null(), null()) };
    if job.is_null() {
        return None;
    }
    // SAFETY: the struct is plain integers and pointers; all-zero is valid.
    let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: `limits` is a fully initialised struct of the class and size passed.
    let set = unsafe {
        SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast::<c_void>(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    };
    if set == 0 {
        // SAFETY: `job` is a handle this function opened and no longer needs.
        unsafe { CloseHandle(job) };
        return None;
    }
    Some(job)
}

/// Puts this process in a kill-on-close job. `false` when the platform has no jobs or a
/// step failed; the helper still runs, and `ping` reports it.
#[cfg(windows)]
pub fn contain_children() -> bool {
    use windows_sys::Win32::System::Threading::GetCurrentProcess;

    let Some(job) = kill_on_close_job() else {
        return false;
    };
    // SAFETY: `job` is a valid job handle and the pseudo-handle names this process.
    if unsafe { AssignProcessToJobObject(job, GetCurrentProcess()) } == 0 {
        // SAFETY: `job` is a handle this function opened and no longer needs.
        unsafe { CloseHandle(job) };
        return false;
    }
    // The handle is kept open on purpose until the process exits: closing it is what
    // ends the children.
    true
}

/// A job of its own for one child and everything it starts, so that tree alone can be
/// ended: by [`CaptureJob::terminate`], and in any case when the value drops. Jobs nest,
/// so the child also stays in the helper's own job.
#[cfg(windows)]
pub struct CaptureJob(HANDLE);

// SAFETY: a job handle is a kernel object reference with no thread affinity; the value
// is owned by one thread at a time and closed once, in `drop`.
#[cfg(windows)]
unsafe impl Send for CaptureJob {}

#[cfg(windows)]
impl CaptureJob {
    pub fn new() -> Option<Self> {
        kill_on_close_job().map(Self)
    }

    /// Adds a started child. `false` when Windows refused.
    pub fn assign(&self, child: &std::process::Child) -> bool {
        use std::os::windows::io::AsRawHandle;
        // SAFETY: both handles are valid: the job is owned by `self` and the process
        // handle is owned by `child`, which outlives the call.
        unsafe { AssignProcessToJobObject(self.0, child.as_raw_handle()) != 0 }
    }

    /// The working set of every process in the job, summed. `None` when Windows would
    /// not list the job. A process that ends between the list and the look counts as zero.
    pub fn memory_bytes(&self) -> Option<u64> {
        use std::ffi::c_void;
        use std::mem::{size_of, zeroed};
        use std::ptr::null_mut;

        use windows_sys::Win32::System::JobObjects::{
            JobObjectBasicProcessIdList, QueryInformationJobObject,
        };
        use windows_sys::Win32::System::ProcessStatus::{
            K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS,
        };
        use windows_sys::Win32::System::Threading::{
            OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };

        /// `JOBOBJECT_BASIC_PROCESS_ID_LIST` with room for [`LISTED`] ids.
        const LISTED: usize = 256;
        #[repr(C)]
        struct ProcessIds {
            assigned: u32,
            listed: u32,
            ids: [usize; LISTED],
        }

        // SAFETY: the struct is plain integers; all-zero is valid.
        let mut list: ProcessIds = unsafe { zeroed() };
        // SAFETY: the job handle is owned by `self`; the buffer is a struct of the class
        // and size passed. A job with more than `LISTED` processes makes the call report
        // failure after filling what fits, so the result is read from the counts.
        unsafe {
            QueryInformationJobObject(
                self.0,
                JobObjectBasicProcessIdList,
                (&raw mut list).cast::<c_void>(),
                size_of::<ProcessIds>() as u32,
                null_mut(),
            )
        };
        let listed = (list.listed as usize).min(LISTED);
        if list.assigned == 0 && listed == 0 {
            return None;
        }
        let mut total = 0u64;
        for id in &list.ids[..listed] {
            let Ok(pid) = u32::try_from(*id) else {
                continue;
            };
            // SAFETY: OpenProcess takes integers; a null handle means the process is
            // gone or closed to us, and is skipped.
            let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
            if process.is_null() {
                continue;
            }
            // SAFETY: the struct is plain integers; all-zero is valid.
            let mut counters: PROCESS_MEMORY_COUNTERS = unsafe { zeroed() };
            // SAFETY: `process` is a handle opened above; `counters` is a struct of the
            // size passed.
            let read = unsafe {
                K32GetProcessMemoryInfo(
                    process,
                    &raw mut counters,
                    size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
                )
            };
            if read != 0 {
                total = total.saturating_add(counters.WorkingSetSize as u64);
            }
            // SAFETY: `process` was opened above and is closed exactly once.
            unsafe { CloseHandle(process) };
        }
        Some(total)
    }

    /// Ends every process in the job.
    pub fn terminate(&self) {
        use windows_sys::Win32::System::JobObjects::TerminateJobObject;
        // SAFETY: the job handle is owned by `self` and still open.
        unsafe { TerminateJobObject(self.0, 1) };
    }
}

#[cfg(windows)]
impl Drop for CaptureJob {
    fn drop(&mut self) {
        self.terminate();
        // SAFETY: the handle was opened by `new` and is closed exactly once, here.
        unsafe { CloseHandle(self.0) };
    }
}

/// Ends the process group a capture child leads (it was started with its own group), and
/// every process still in it. Only that group's id is signalled, never a name.
#[cfg(unix)]
pub fn kill_process_group(leader: u32) {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    const SIGKILL: i32 = 9;
    if let Ok(group) = i32::try_from(leader) {
        if group > 0 {
            // SAFETY: kill(2) takes two integers and touches no memory; the negative id
            // names the group the helper created for this child.
            unsafe { kill(-group, SIGKILL) };
        }
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use std::ffi::{c_int, c_ulong};

    extern "C" {
        fn prctl(option: c_int, ...) -> c_int;
        fn kill(pid: c_int, sig: c_int) -> c_int;
        fn waitpid(pid: c_int, status: *mut c_int, options: c_int) -> c_int;
    }

    const PR_SET_PDEATHSIG: c_int = 1;
    const PR_SET_CHILD_SUBREAPER: c_int = 36;
    const SIGKILL: c_int = 9;
    const WNOHANG: c_int = 1;
    const ZERO: c_ulong = 0;
    /// How long one capture's end may spend waiting for killed processes to go.
    const REAP_LIMIT: std::time::Duration = std::time::Duration::from_millis(500);

    /// Makes this process the one orphaned descendants are handed to, so a process that
    /// left its group is still a child of the helper once its own parent has ended.
    pub fn adopt_orphans() -> bool {
        const ON: c_ulong = 1;
        // SAFETY: prctl with integer arguments only; it touches no memory of ours.
        unsafe { prctl(PR_SET_CHILD_SUBREAPER, ON, ZERO, ZERO, ZERO) == 0 }
    }

    /// For a child, between fork and exec: be killed when the parent ends.
    pub fn die_with_parent() {
        const SIGNAL: c_ulong = 9;
        // SAFETY: prctl with integer arguments only; async-signal-safe.
        unsafe { prctl(PR_SET_PDEATHSIG, SIGNAL, ZERO, ZERO, ZERO) };
    }

    /// The parent process id and the process group id from `/proc/<pid>/stat`: the two
    /// fields after the state, read after the last `)` because the command name may hold
    /// spaces and brackets.
    fn parent_and_group(pid: c_int) -> Option<(u32, u32)> {
        let stat = std::fs::read(format!("/proc/{pid}/stat")).ok()?;
        let stat = String::from_utf8_lossy(&stat);
        let rest = stat.get(stat.rfind(')')? + 1..)?;
        let mut fields = rest.split_whitespace().skip(1);
        Some((fields.next()?.parse().ok()?, fields.next()?.parse().ok()?))
    }

    /// The resident memory of every process in process group `group`, summed from
    /// `/proc/<pid>/statm` (its second field, in pages). `None` when `/proc` cannot be
    /// listed.
    pub fn group_memory_bytes(group: u32) -> Option<u64> {
        extern "C" {
            fn sysconf(name: c_int) -> std::ffi::c_long;
        }
        const SC_PAGESIZE: c_int = 30;
        // SAFETY: sysconf takes one integer and touches no memory of ours.
        let page = u64::try_from(unsafe { sysconf(SC_PAGESIZE) }).unwrap_or(4096);
        let entries = std::fs::read_dir("/proc").ok()?;
        let mut total = 0u64;
        for entry in entries.flatten() {
            let Some(pid) = entry
                .file_name()
                .to_str()
                .and_then(|text| text.parse::<c_int>().ok())
            else {
                continue;
            };
            if !matches!(parent_and_group(pid), Some((_, its_group)) if its_group == group) {
                continue;
            }
            let pages = std::fs::read_to_string(format!("/proc/{pid}/statm"))
                .ok()
                .and_then(|statm| statm.split_whitespace().nth(1)?.parse::<u64>().ok())
                .unwrap_or(0);
            total = total.saturating_add(pages.saturating_mul(page));
        }
        Some(total)
    }

    /// Whether the process was started with `needle` (`NAME=value`) in its environment.
    fn carries(pid: c_int, needle: &[u8]) -> bool {
        std::fs::read(format!("/proc/{pid}/environ"))
            .is_ok_and(|bytes| bytes.split(|byte| *byte == 0).any(|item| item == needle))
    }

    /// Ends every child of this process that carries `name=mark` in its environment or
    /// is still in the capture's own process group `group`, and what is handed over when
    /// those end. The group's members were killed already; waiting for them here keeps a
    /// timed-out capture from leaving defunct processes behind. A process is signalled
    /// only by its own id and only when it belongs to this capture, so nothing else the
    /// helper started (or a test running beside this one) is touched.
    ///
    /// The wait is bounded: a killed process that does not go within the limit (one
    /// stuck in the kernel on a dead mount) is left, so the helper keeps answering.
    pub fn kill_marked_orphans(name: &str, mark: &str, group: u32) {
        let me = std::process::id();
        let deadline = std::time::Instant::now() + REAP_LIMIT;
        let needle = format!("{name}={mark}").into_bytes();
        // Killed here and not yet gone. Once dead a process no longer shows its
        // environment, so it is remembered by id rather than found again by its mark.
        let mut pending: Vec<c_int> = Vec::new();
        loop {
            let Ok(entries) = std::fs::read_dir("/proc") else {
                return;
            };
            let mut found = false;
            for entry in entries.flatten() {
                let Some(pid) = entry
                    .file_name()
                    .to_str()
                    .and_then(|text| text.parse::<c_int>().ok())
                else {
                    continue;
                };
                let Some((parent, its_group)) = parent_and_group(pid) else {
                    continue;
                };
                if pid <= 1 || parent != me || !(its_group == group || carries(pid, &needle)) {
                    continue;
                }
                found = true;
                // SAFETY: kill takes two integers; the id names a child of this process
                // that belongs to this capture.
                unsafe { kill(pid, SIGKILL) };
                if !pending.contains(&pid) {
                    pending.push(pid);
                }
            }
            // SAFETY: waitpid takes integers and a null status pointer and does not
            // block; 0 means the child has not ended yet, anything else that it is gone.
            pending.retain(|pid| unsafe { waitpid(*pid, std::ptr::null_mut(), WNOHANG) } == 0);
            if (!found && pending.is_empty()) || std::time::Instant::now() >= deadline {
                return;
            }
            // Give the killed processes a moment to end before the next look.
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
    }
}

#[cfg(target_os = "linux")]
pub use linux::{die_with_parent, group_memory_bytes, kill_marked_orphans};

/// On Linux the helper asks to be handed orphaned descendants, which is what lets a
/// capture end a process that left its group. `true` when that is in place.
#[cfg(target_os = "linux")]
pub fn contain_children() -> bool {
    linux::adopt_orphans()
}

#[cfg(not(any(windows, target_os = "linux")))]
pub fn contain_children() -> bool {
    false
}
