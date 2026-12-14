'use strict';

// The Team tab's stylesheets as the tab loads them (VIEW_STYLES, in order). `team-chat` and `team-projects` are each
// several files; a test that looks into one reads them joined in load order, so a rule is found wherever it lives.
// `flat` folds every whitespace run to one space, which reads a multi-line rule as the one-line form.

const fs = require('node:fs');
const path = require('node:path');
const { VIEW_STYLES } = require('../../renderer/team/renderer-team-tab-gate');

const ROOT = path.resolve(__dirname, '..', '..');

function teamSheetFiles(prefix) {
  return VIEW_STYLES.filter((href) => path.posix.basename(href).startsWith(prefix));
}

function readTeamCss(prefix, { flat = false } = {}) {
  const files = teamSheetFiles(prefix);
  if (!files.length) throw new Error('no Team stylesheet starts with ' + prefix);
  const text = files.map((href) => fs.readFileSync(path.join(ROOT, href), 'utf8')).join('\n');
  return flat ? text.replace(/\s+/g, ' ') : text;
}

module.exports = { ROOT, teamSheetFiles, readTeamCss };
