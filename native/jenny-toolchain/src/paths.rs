//! Containment: a root-relative file must resolve, links and junctions followed, to a
//! regular file inside the root's real path. Electron already resolved the root; the
//! helper checks again before it reads anything.

use std::fs;
use std::path::{Component, Path, PathBuf};

use crate::protocol::Failure;

/// The largest file the helper reads.
pub const MAX_FILE_BYTES: u64 = 256 * 1024;

/// The largest file `fs.read` returns (row 224 C8d): the agent's documents for the
/// language servers. Kept well under the 1 MiB reply frame once JSON-escaped.
pub const MAX_READ_BYTES: u64 = 384 * 1024;

/// The real path of `relative` under `root`, or the reason it is refused.
pub fn contained_file(root: &str, relative: &str) -> Result<PathBuf, Failure> {
    resolve(root, relative, MAX_FILE_BYTES).map(|(_, file)| file)
}

/// The root's real path and the real path of `relative` under it, refused as
/// [`contained_file`] refuses, with `max_bytes` as the size cap.
fn resolve(root: &str, relative: &str, max_bytes: u64) -> Result<(PathBuf, PathBuf), Failure> {
    let root_path = Path::new(root);
    if root.is_empty() || !root_path.is_absolute() {
        return Err(Failure::new(
            "bad_root",
            "The root is not an absolute path.",
        ));
    }
    let root_real = fs::canonicalize(root_path)
        .map_err(|_| Failure::new("bad_root", "The root cannot be read."))?;
    if relative.is_empty() || relative.len() > 4096 || relative.contains('\0') {
        return Err(Failure::new("bad_path", "The path is empty or invalid."));
    }
    let relative_path = Path::new(relative);
    let escapes = relative_path.components().any(|component| {
        matches!(
            component,
            Component::ParentDir | Component::RootDir | Component::Prefix(_)
        )
    });
    if escapes || relative_path.is_absolute() {
        return Err(Failure::new(
            "outside_root",
            "The path leaves the project folder.",
        ));
    }
    let real = fs::canonicalize(root_real.join(relative_path))
        .map_err(|_| Failure::new("not_found", "The file does not exist."))?;
    if !real.starts_with(&root_real) {
        return Err(Failure::new(
            "outside_root",
            "The path leaves the project folder.",
        ));
    }
    let metadata =
        fs::metadata(&real).map_err(|_| Failure::new("not_found", "The file does not exist."))?;
    if !metadata.is_file() {
        return Err(Failure::new("not_a_file", "The path is not a file."));
    }
    if metadata.len() > max_bytes {
        return Err(too_large(max_bytes));
    }
    Ok((root_real, real))
}

fn too_large(max_bytes: u64) -> Failure {
    Failure::new(
        "too_large",
        format!("The file is larger than {} KiB.", max_bytes / 1024),
    )
}

/// A contained file opened for reading, with its bytes. On Windows the handle shares
/// read access only, so while it is held nobody can write, rename or delete the file and
/// the bytes read here are the bytes a shell later reads.
pub struct HeldFile {
    /// The root's real path.
    pub root: PathBuf,
    /// The file's real path.
    pub path: PathBuf,
    pub bytes: Vec<u8>,
    _file: fs::File,
}

/// Opens and reads a contained file of at most `max_bytes`.
pub fn hold_contained(root: &str, relative: &str, max_bytes: u64) -> Result<HeldFile, Failure> {
    use std::io::Read;

    let (root, path) = resolve(root, relative, max_bytes)?;
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        /// `FILE_SHARE_READ`: others may read but not write, rename or delete.
        const FILE_SHARE_READ: u32 = 0x0000_0001;
        options.share_mode(FILE_SHARE_READ);
    }
    let file = options
        .open(&path)
        .map_err(|_| Failure::new("not_found", "The file cannot be read."))?;
    // The path is resolved again now the file is held: a folder swapped for a link or a
    // junction between the check and the open would show here.
    let again = fs::canonicalize(&path)
        .map_err(|_| Failure::new("not_found", "The file cannot be read."))?;
    if again != path || !again.starts_with(&root) {
        return Err(Failure::new(
            "outside_root",
            "The path leaves the project folder.",
        ));
    }
    // Row 224 C8d: where the opened handle itself points. A name that resolved inside the
    // root but opened something else (a swap between the check and the open) is refused
    // here; this is what the name check above cannot see.
    if let Some(opened) = handle_real_path(&file) {
        if opened != path || !opened.starts_with(&root) {
            return Err(Failure::new(
                "outside_root",
                "The path leaves the project folder.",
            ));
        }
    }
    let mut bytes = Vec::new();
    (&file)
        .take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| Failure::new("not_found", "The file cannot be read."))?;
    if bytes.len() as u64 > max_bytes {
        return Err(too_large(max_bytes));
    }
    Ok(HeldFile {
        root,
        path,
        bytes,
        _file: file,
    })
}

/// The real path of an opened file, read from the handle: `GetFinalPathNameByHandleW` on
/// Windows (the same `\\?\` form `fs::canonicalize` gives), `/proc/self/fd` on Linux.
/// `None` where the platform offers neither (macOS without `libc`); the name check in
/// [`hold_contained`] still applies there.
fn handle_real_path(file: &fs::File) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStringExt;
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFinalPathNameByHandleW, FILE_NAME_NORMALIZED, VOLUME_NAME_DOS,
        };
        let mut buffer = vec![0u16; 1024];
        loop {
            let capacity = u32::try_from(buffer.len()).ok()?;
            // SAFETY: the handle is the open file's and lives for this call; the buffer
            // holds `capacity` UTF-16 units.
            let written = unsafe {
                GetFinalPathNameByHandleW(
                    file.as_raw_handle(),
                    buffer.as_mut_ptr(),
                    capacity,
                    FILE_NAME_NORMALIZED | VOLUME_NAME_DOS,
                )
            };
            let written = usize::try_from(written).ok()?;
            if written == 0 {
                return None;
            }
            if written < buffer.len() {
                buffer.truncate(written);
                return Some(PathBuf::from(std::ffi::OsString::from_wide(&buffer)));
            }
            if written > 32 * 1024 {
                return None;
            }
            buffer = vec![0u16; written + 1];
        }
    }
    #[cfg(target_os = "linux")]
    {
        use std::os::fd::AsRawFd;
        fs::read_link(format!("/proc/self/fd/{}", file.as_raw_fd())).ok()
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = file;
        None
    }
}

/// `fs.read` (row 224 C8d): a contained file's UTF-8 text, a leading byte-order mark
/// removed, read through the held handle whose own path was checked inside the root.
/// Params `{ root, path }`; answers `{ text, bytes }`.
pub fn read_held_text(
    params: &serde_json::Map<String, serde_json::Value>,
) -> Result<serde_json::Value, Failure> {
    let root = crate::dispatch::string_param(params, "root")?;
    let relative = crate::dispatch::string_param(params, "path")?;
    let held = hold_contained(root, relative, MAX_READ_BYTES)?;
    let bytes = held.bytes.len();
    let text = String::from_utf8(held.bytes)
        .map_err(|_| Failure::new("not_utf8", "The file is not UTF-8."))?;
    let text = text
        .strip_prefix('\u{feff}')
        .map(str::to_owned)
        .unwrap_or(text);
    Ok(serde_json::json!({ "text": text, "bytes": bytes }))
}

/// The form of a real path handed to a shell or used as a working directory. Windows
/// real paths carry the `\\?\` prefix, which `cmd` refuses as a working directory and
/// PowerShell handles poorly; the prefix is dropped only when the shorter path resolves
/// back to the same real path, so no name changes meaning.
pub fn shell_path(real: &Path) -> Result<PathBuf, Failure> {
    #[cfg(windows)]
    {
        let text = real.to_string_lossy();
        let plain = if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
            PathBuf::from(format!(r"\\{rest}"))
        } else if let Some(rest) = text.strip_prefix(r"\\?\") {
            PathBuf::from(rest)
        } else {
            return Ok(real.to_path_buf());
        };
        match fs::canonicalize(&plain) {
            Ok(again) if again == real => Ok(plain),
            _ => Err(Failure::new(
                "bad_path",
                "The path cannot be handed to a shell.",
            )),
        }
    }
    #[cfg(not(windows))]
    {
        Ok(real.to_path_buf())
    }
}

/// What a root-relative path is, once links and junctions are followed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Spot {
    /// Nothing is there, or it cannot be resolved.
    Missing,
    /// It resolves outside the root (or the relative path itself climbs out of it).
    Outside,
    File,
    Dir,
}

/// Classifies `relative` under the root's real path without reading it. Target discovery
/// asks this before it lists a folder or opens a file, so a link out of the root is
/// never followed.
pub fn classify(root_real: &Path, relative: &str) -> Spot {
    let relative_path = Path::new(relative);
    let escapes = relative.contains(char::from(0))
        || relative_path.is_absolute()
        || relative_path.components().any(|component| {
            matches!(
                component,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        });
    if escapes {
        return Spot::Outside;
    }
    let Ok(real) = fs::canonicalize(root_real.join(relative_path)) else {
        return Spot::Missing;
    };
    if !real.starts_with(root_real) {
        return Spot::Outside;
    }
    match fs::metadata(&real) {
        Ok(metadata) if metadata.is_dir() => Spot::Dir,
        Ok(metadata) if metadata.is_file() => Spot::File,
        _ => Spot::Missing,
    }
}

/// The entry names of a folder, sorted, at most `limit` of them. Call it only for a
/// path [`classify`] reported as a folder; entries that are not valid UTF-8 are left out.
pub fn list_names(root_real: &Path, relative: &str, limit: usize) -> Vec<String> {
    let Ok(entries) = fs::read_dir(root_real.join(relative)) else {
        return Vec::new();
    };
    // The `limit` smallest names, without ever holding more than `limit + 1` of them: a
    // folder with millions of entries costs time, not memory.
    let mut smallest = std::collections::BinaryHeap::with_capacity(limit + 1);
    for name in entries.filter_map(|entry| entry.ok()?.file_name().into_string().ok()) {
        smallest.push(name);
        if smallest.len() > limit {
            smallest.pop();
        }
    }
    smallest.into_sorted_vec()
}

/// The greatest file name in a folder that starts with `prefix` and ends with `suffix`.
/// Call it only for a path [`classify`] reported as a folder; entries that are not valid
/// UTF-8 are left out. It keeps one name at a time, whatever the folder holds.
pub fn greatest_name(
    root_real: &Path,
    relative: &str,
    prefix: &str,
    suffix: &str,
) -> Option<String> {
    let entries = fs::read_dir(root_real.join(relative)).ok()?;
    entries
        .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
        .filter(|name| {
            name.len() > prefix.len() + suffix.len()
                && name.starts_with(prefix)
                && name.ends_with(suffix)
        })
        .max()
}

/// Creates the folders of `relative_dir` under `root` and an empty file `name` in the last
/// one. Returns `true` when the file is new and `false` when it was already there (it is
/// never opened for writing or changed). Nothing is deleted or overwritten.
///
/// Containment: each existing step of the path is resolved, links and junctions followed,
/// and must stay inside the root's real path before anything is created; the final folder
/// is resolved again before the file is made.
pub fn create_empty_file_contained(
    root: &str,
    relative_dir: &str,
    name: &str,
) -> Result<bool, Failure> {
    let root_path = Path::new(root);
    if root.is_empty() || !root_path.is_absolute() {
        return Err(Failure::new(
            "bad_root",
            "The root is not an absolute path.",
        ));
    }
    let root_real = fs::canonicalize(root_path)
        .map_err(|_| Failure::new("bad_root", "The root cannot be read."))?;
    let outside = || Failure::new("outside_root", "The path leaves the project folder.");
    let relative = Path::new(relative_dir);
    if relative_dir.is_empty()
        || name.is_empty()
        || name.contains(['/', '\\', '\0'])
        || !relative
            .components()
            .all(|part| matches!(part, Component::Normal(_)))
    {
        return Err(outside());
    }
    // Resolve every step that exists; the first missing step ends the walk.
    let mut real = root_real.clone();
    let mut missing: Vec<&std::ffi::OsStr> = Vec::new();
    for part in relative.components() {
        let Component::Normal(part) = part else {
            return Err(outside());
        };
        if !missing.is_empty() {
            missing.push(part);
            continue;
        }
        let next = real.join(part);
        if fs::symlink_metadata(&next).is_err() {
            missing.push(part);
            continue;
        }
        // A link that cannot be resolved (it dangles) is refused, not created through.
        let resolved = fs::canonicalize(&next).map_err(|_| outside())?;
        if !resolved.starts_with(&root_real) {
            return Err(outside());
        }
        if !resolved.is_dir() {
            return Err(Failure::new(
                "write_failed",
                "A file is in the way of the build folder.",
            ));
        }
        real = resolved;
    }
    let folder = missing.iter().fold(real, |path, part| path.join(part));
    if !missing.is_empty() {
        fs::create_dir_all(&folder)
            .map_err(|_| Failure::new("write_failed", "The folders cannot be created."))?;
    }
    let folder_real = fs::canonicalize(&folder)
        .map_err(|_| Failure::new("write_failed", "The folder cannot be read."))?;
    if !folder_real.starts_with(&root_real) {
        return Err(outside());
    }
    let file = folder_real.join(name);
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&file)
    {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            match fs::symlink_metadata(&file) {
                Ok(meta) if meta.is_file() => Ok(false),
                _ => Err(Failure::new(
                    "write_failed",
                    "Something other than a file is in the way.",
                )),
            }
        }
        Err(_) => Err(Failure::new("write_failed", "The file cannot be written.")),
    }
}

/// Reads a contained file as UTF-8 text, a leading byte-order mark removed.
pub fn read_contained_text(root: &str, relative: &str) -> Result<String, Failure> {
    let real = contained_file(root, relative)?;
    let bytes =
        fs::read(real).map_err(|_| Failure::new("not_found", "The file cannot be read."))?;
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err(Failure::new(
            "too_large",
            "The file is larger than 256 KiB.",
        ));
    }
    let text =
        String::from_utf8(bytes).map_err(|_| Failure::new("not_utf8", "The file is not UTF-8."))?;
    Ok(text
        .strip_prefix('\u{feff}')
        .map(str::to_owned)
        .unwrap_or(text))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "jenny-toolchain-paths-{name}-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("project").join("sub")).unwrap();
        fs::write(dir.join("project").join(".env"), "A=1\n").unwrap();
        fs::write(dir.join("outside.env"), "B=2\n").unwrap();
        dir
    }

    #[test]
    fn reads_a_file_inside_the_root() {
        let dir = scratch("inside");
        let root = dir.join("project");
        let text = read_contained_text(root.to_str().unwrap(), ".env").unwrap();
        assert_eq!(text, "A=1\n");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn refuses_escapes_absolute_paths_and_folders() {
        let dir = scratch("escape");
        let root = dir.join("project");
        let root = root.to_str().unwrap();
        assert_eq!(
            contained_file(root, "../outside.env").unwrap_err().code,
            "outside_root"
        );
        let absolute = dir.join("outside.env");
        assert_eq!(
            contained_file(root, absolute.to_str().unwrap())
                .unwrap_err()
                .code,
            "outside_root"
        );
        assert_eq!(contained_file(root, "sub").unwrap_err().code, "not_a_file");
        assert_eq!(
            contained_file(root, "missing").unwrap_err().code,
            "not_found"
        );
        assert_eq!(
            contained_file("relative", ".env").unwrap_err().code,
            "bad_root"
        );
        assert_eq!(contained_file(root, "").unwrap_err().code, "bad_path");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn refuses_a_large_file() {
        let dir = scratch("large");
        let root = dir.join("project");
        fs::write(
            root.join("big.env"),
            vec![b'a'; (MAX_FILE_BYTES + 1) as usize],
        )
        .unwrap();
        assert_eq!(
            contained_file(root.to_str().unwrap(), "big.env")
                .unwrap_err()
                .code,
            "too_large"
        );
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn holds_a_contained_file_with_its_own_cap() {
        let dir = scratch("hold");
        let root = dir.join("project");
        let root_text = root.to_str().unwrap();
        let held = hold_contained(root_text, ".env", 4).unwrap();
        assert_eq!(held.bytes, b"A=1\n");
        assert_eq!(held.root, fs::canonicalize(&root).unwrap());
        assert!(held.path.ends_with(".env"));
        // Windows: nobody may change the file while it is held.
        #[cfg(windows)]
        assert!(fs::write(root.join(".env"), "B=2\n").is_err());
        drop(held);
        assert_eq!(
            hold_contained(root_text, ".env", 3).err().unwrap().code,
            "too_large"
        );
        assert_eq!(
            hold_contained(root_text, "../outside.env", 1024)
                .err()
                .unwrap()
                .code,
            "outside_root"
        );
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn a_shell_path_names_the_same_file() {
        let dir = scratch("shell");
        let real = fs::canonicalize(dir.join("project").join(".env")).unwrap();
        let plain = shell_path(&real).unwrap();
        assert_eq!(fs::canonicalize(&plain).unwrap(), real);
        assert!(!plain.to_string_lossy().starts_with(r"\\?\"));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn classifies_paths_and_lists_names_without_leaving_the_root() {
        let dir = scratch("classify");
        let root = fs::canonicalize(dir.join("project")).unwrap();
        assert_eq!(classify(&root, ".env"), Spot::File);
        assert_eq!(classify(&root, "sub"), Spot::Dir);
        assert_eq!(classify(&root, "."), Spot::Dir);
        assert_eq!(classify(&root, "nope"), Spot::Missing);
        assert_eq!(classify(&root, "../outside.env"), Spot::Outside);
        assert_eq!(classify(&root, "sub/../.env"), Spot::Outside);
        assert_eq!(list_names(&root, ".", 10), [".env", "sub"]);
        assert_eq!(list_names(&root, ".", 1), [".env"]);
        assert!(list_names(&root, "nope", 10).is_empty());
        let _ = fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_link_that_leaves_the_root() {
        let dir = scratch("link");
        let root = dir.join("project");
        std::os::unix::fs::symlink(dir.join("outside.env"), root.join("link.env")).unwrap();
        assert_eq!(
            contained_file(root.to_str().unwrap(), "link.env")
                .unwrap_err()
                .code,
            "outside_root"
        );
        let _ = fs::remove_dir_all(dir);
    }
}
