'use strict';

// Where a native helper binary that ships beside the sidecar is: `<resources>/sidecar/`
// in a packaged app, `build/sidecar/` in a source checkout. One lookup for every such
// helper (jenny-computer, jenny-toolchain). The team bridge keeps its own copy in
// server/team/transport/bridge-binary.js, because server/ does not import services/.

const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

/** `<stem>.exe` on Windows, `<stem>` elsewhere. */
function sidecarBinaryName(stem, platform = process.platform) {
  return platform === 'win32' ? `${stem}.exe` : stem;
}

/** The first existing candidate for `stem`, or null. */
function resolveSidecarBinary(stem, {
  resourcesPath = process.resourcesPath,
  root = REPO_ROOT,
  exists = fs.existsSync,
  platform = process.platform,
} = {}) {
  const name = sidecarBinaryName(stem, platform);
  const candidates = [];
  if (typeof resourcesPath === 'string' && resourcesPath !== '') {
    candidates.push(path.join(resourcesPath, 'sidecar', name));
  }
  candidates.push(path.join(root, 'build', 'sidecar', name));
  return candidates.find((candidate) => exists(candidate)) ?? null;
}

module.exports = { resolveSidecarBinary, sidecarBinaryName };
