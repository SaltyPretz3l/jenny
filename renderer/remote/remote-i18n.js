'use strict';

// The phone page's own string helper. Every visible string is one call,
// jt('remote.pwa.<area>.<name>', 'English default', { name: value }), with a literal key and default so
// the repository's string ledger can read it. Delegates placeholder interpolation to renderer/shared/i18n-utils.js.
const { interpolate } = require('../../shared/i18n-utils');

function jt(key, englishDefault, params) {
  return interpolate(englishDefault, params);
}

module.exports = { jt };
