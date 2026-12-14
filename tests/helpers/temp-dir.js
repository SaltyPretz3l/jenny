'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

function makeTempDir(t, prefix = 'jenny-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  if (t && typeof t.after === 'function') {
    t.after(() => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (_error) {
        /* best-effort temp cleanup */
      }
    });
  }
  return dir;
}

module.exports = { makeTempDir };
