// Ownership and permission checks for state files. POSIX mode bits mean nothing
// on Windows (Node reports 0o666/0o777 there), so on Windows the state directory's
// ACL is what protects these files: the installer restricts it to SYSTEM and
// Administrators.
const windows = process.platform === 'win32';

// true when nobody but the owner can read or write the file
export function hasPrivateMode(st) {
  return windows || (st.mode & 0o077) === 0;
}

// true when the file is owner-only and owned by the user running this process
export function isOwnerOnly(st) {
  return hasPrivateMode(st) && (!process.getuid || st.uid === process.getuid());
}
