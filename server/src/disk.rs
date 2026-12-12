//! Free space on the cache volume. Transcodes and encodes write gigabytes there: below a
//! reserve they stop starting (and HLS sessions are evicted) before the disk fills up and
//! takes SQLite, the logs and every other write down with it.

use std::path::Path;

/// Bytes the current user may still write on the volume holding `path` (the nearest
/// existing ancestor). `None` when it can't be told: callers then go ahead.
pub fn available_bytes(path: &Path) -> Option<u64> {
    let existing = path.ancestors().find(|p| p.exists())?;
    available_on(existing)
}

#[cfg(unix)]
fn available_on(path: &Path) -> Option<u64> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    let c_path = CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut stat = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: `c_path` is a valid NUL-terminated string and `stat` is a writable buffer
    // of the right type; it is only read when statvfs reports success.
    let ok = unsafe { libc::statvfs(c_path.as_ptr(), stat.as_mut_ptr()) } == 0;
    if !ok {
        return None;
    }
    let stat = unsafe { stat.assume_init() };
    #[allow(clippy::unnecessary_cast, clippy::useless_conversion)]
    Some((stat.f_bavail as u64).saturating_mul(stat.f_frsize as u64))
}

#[cfg(not(unix))]
fn available_on(_path: &Path) -> Option<u64> {
    None
}

/// Whether `needed` more bytes fit on the volume of `path` while keeping `reserve` free.
/// Unknown free space counts as enough.
pub fn fits(path: &Path, needed: u64, reserve: u64) -> bool {
    available_bytes(path).is_none_or(|free| free >= needed.saturating_add(reserve))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_free_space_of_an_existing_folder() {
        let dir = tempfile::tempdir().unwrap();
        assert!(available_bytes(dir.path()).is_some_and(|b| b > 0));
    }

    #[test]
    fn uses_the_nearest_existing_ancestor() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("not/yet/created");
        assert_eq!(
            available_bytes(&missing).is_some(),
            available_bytes(dir.path()).is_some()
        );
    }

    #[test]
    fn fits_with_no_reserve_and_not_with_an_impossible_one() {
        let dir = tempfile::tempdir().unwrap();
        assert!(fits(dir.path(), 0, 0));
        assert!(!fits(dir.path(), u64::MAX / 2, u64::MAX / 2));
    }
}
