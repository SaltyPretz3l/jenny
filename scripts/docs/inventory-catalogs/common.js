'use strict';

// Shared rendering helpers for the inventory catalog generator
// (scripts/docs/generate-inventory-catalogs.js). Pure functions only.

const GENERATOR_PATH = 'scripts/docs/generate-inventory-catalogs.js';
// Catalogs live in docs/inventory/catalogs/, three levels below the repo root.
const REPO_LINK_PREFIX = '../../../';

// Plain code-unit order: the same on every machine and locale.
function cmp(a, b) {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

function escapeCell(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
}

// A code span for a table cell: backticks inside the text defeat a code span, so fall back to plain text.
function code(value) {
  const text = escapeCell(value);
  if (text === '') return '';
  return text.includes('`') ? text : `\`${text}\``;
}

function yesNo(value) {
  return value ? 'yes' : 'no';
}

function repoLink(repoPath) {
  return `[${repoPath}](${REPO_LINK_PREFIX}${repoPath})`;
}

function table(headers, rows) {
  const lines = [
    `| ${headers.join(' | ')} |`,
    `|${headers.map(() => '---').join('|')}|`,
  ];
  for (const row of rows) lines.push(`| ${row.join(' | ')} |`);
  return lines.join('\n');
}

// One catalog file: front matter, H1, source sentence, regenerate note, then the body blocks.
function renderCatalog({ name, title, sources, intro, blocks }) {
  const sourceLinks = sources.map(repoLink).join(', ');
  const lines = [
    '---',
    'kind: jenny-inventory-catalog',
    `catalog: ${name}`,
    `generated_by: ${GENERATOR_PATH}`,
    '---',
    '',
    `# ${title}`,
    '',
    `${intro} Built from ${sourceLinks}.`,
    '',
    `Generated; do not edit by hand. Regenerate with \`node ${GENERATOR_PATH}\`.`,
    '',
    ...blocks.map((block) => `${block}\n`),
  ];
  return `${lines.join('\n').replace(/\n+$/, '')}\n`;
}

const DEFAULT_PREVIEW_LIMIT = 80;

function formatDefault(value) {
  const json = value === undefined ? 'undefined' : JSON.stringify(value);
  if (json.length <= DEFAULT_PREVIEW_LIMIT) return json;
  return `${json.slice(0, DEFAULT_PREVIEW_LIMIT)}...`;
}

module.exports = {
  GENERATOR_PATH,
  REPO_LINK_PREFIX,
  cmp,
  code,
  escapeCell,
  formatDefault,
  renderCatalog,
  repoLink,
  table,
  yesNo,
};
