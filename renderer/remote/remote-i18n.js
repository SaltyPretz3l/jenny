'use strict';

// The phone page's own string helper. Every visible string is one call,
// jt('remote.pwa.<area>.<name>', 'English default', { name: value }), with a literal key and default so
// the repository's string ledger can read it. There is no catalogue on the phone yet (the desktop's
// catalogues are not shipped to it): the default is returned with its {name} placeholders filled.
function jt(key, englishDefault, params) {
  const text = String(englishDefault);
  if (!params || typeof params !== 'object') return text;
  return text.replace(/\{(\w+)\}/g, (match, name) => (
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match
  ));
}

module.exports = { jt };
