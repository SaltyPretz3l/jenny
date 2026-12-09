'use strict';

// Where the `jenny-computer` helper binary is: the shared native-helper lookup in
// services/backend/sidecar-binary.js. No binary means the feature is unavailable, which
// is not an error.

const { resolveSidecarBinary, sidecarBinaryName } = require('../backend/sidecar-binary');

const STEM = 'jenny-computer';
const BINARY_NAME = sidecarBinaryName(STEM);

/** The first existing candidate (absolute when its inputs are), or '' when there is none. */
function resolveHelperBinary(options = {}) {
  return resolveSidecarBinary(STEM, options) ?? '';
}

module.exports = { BINARY_NAME, resolveHelperBinary };
