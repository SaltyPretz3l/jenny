'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '../..');
const PYTHON = path.join(ROOT, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const PROBE = `import base64, json, sys, traceback
from sidecar.runtime.continuation_codec import decode_continuation_checkpoint, encode_continuation_checkpoint
out = {}
for key, text in json.loads(sys.stdin.buffer.read()).items():
    try:
        encoded = encode_continuation_checkpoint(decode_continuation_checkpoint(base64.b64decode(text, validate=True)))
        out[key] = {'body': base64.b64encode(encoded.body).decode('ascii'), 'sha256': encoded.sha256}
    except Exception:
        out[key] = {'error': traceback.format_exc()}
sys.stdout.write(json.dumps(out, sort_keys=True, separators=(',', ':')))`;

// Decodes and re-encodes many continuation bodies (base64 by key) in one Python start. The result maps
// each key to { body, sha256 } or { error } for the body that Python's codec refused.
function roundTripThroughPython(basesByKey) {
  const result = spawnSync(PYTHON, ['-c', PROBE], { cwd: ROOT, input: Buffer.from(JSON.stringify(basesByKey), 'utf8'),
    encoding: 'utf8', timeout: 30_000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

module.exports = { roundTripThroughPython };
