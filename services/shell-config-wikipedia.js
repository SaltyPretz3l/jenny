'use strict';

// `wikipedia` (row 288): the owner's offline Wikipedia switch and the file they chose. Additive section,
// off by default: no CONFIG_VERSION bump. The path is only kept here; services/kiwix-zim-file.js checks it
// on the disk before every start, and a missing file never clears it.

const ZIM_PATH_MAX_LENGTH = 4096;

function normalizeWikipedia(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const zimPath = typeof source.zimPath === 'string' ? source.zimPath.trim() : '';
  return {
    enabled: source.enabled === true,
    zimPath: zimPath.length <= ZIM_PATH_MAX_LENGTH && !zimPath.includes('\0') ? zimPath : '',
  };
}

module.exports = { normalizeWikipedia };
