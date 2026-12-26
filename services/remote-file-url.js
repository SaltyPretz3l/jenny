'use strict';

/**
 * True for a file: URL that Chromium would serve from another machine. On
 * Windows file://host/... (and file:////host/...) is an SMB/UNC path, which
 * hands the user's NTLM hash to whatever host model-authored content names.
 * Host-less file:/// and file://localhost/ are local. An unparseable value is
 * treated as remote so callers fail closed. Non-file: schemes return false.
 */
function isRemoteFileUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ''));
  } catch (_error) {
    return true;
  }
  if (parsed.protocol !== 'file:') return false;
  const host = parsed.hostname.toLowerCase();
  if (host !== '' && host !== 'localhost') return true;
  let pathname = parsed.pathname || '';
  try {
    pathname = decodeURIComponent(pathname);
  } catch (_error) {
    // Keep the raw path: the %5c/%2f alternatives below still match it.
  }
  // `//server`, `\\server`, `\\?\` and `\\.\` forms after the leading slash.
  return /^\/(?:[\\/]|%5c|%2f)/i.test(parsed.pathname) || /^\/[\\/]/.test(pathname);
}

module.exports = { isRemoteFileUrl };
