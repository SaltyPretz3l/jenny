'use strict';

// Kept dependency-free so main.js can use it before its boot gate
// (services/main/profile-location.js).

const path = require('path');

// A path main may touch on the renderer's word. On win32 only a drive path
// qualifies: a stat, readdir or open of a UNC (\\host\share), device (\\.\,
// \\?\) or root-relative (\dir) path can name another machine, and Windows
// sends that host the user's credentials before any result comes back. A share
// mapped to a drive letter is a drive path, so it keeps working. Shape only.
function isLocalAbsolutePath(value, { platform = process.platform } = {}) {
  if (typeof value !== 'string' || !value || /[\r\n\0]/.test(value)) return false;
  return platform === 'win32' ? /^[A-Za-z]:[\\/]/.test(value) : path.posix.isAbsolute(value);
}

module.exports = { isLocalAbsolutePath };
