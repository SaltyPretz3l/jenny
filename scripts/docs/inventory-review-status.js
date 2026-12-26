#!/usr/bin/env node
'use strict';

// Lists what in docs/inventory/ most needs a review: groups never reviewed first, the ones
// whose code has gone longest without a change on top, then groups whose code changed since
// their review. Reads the "Last reviewed" lines and git; writes nothing, gates nothing.
//
//   node scripts/docs/inventory-review-status.js [--limit=N | --all] [--system=<name>]

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const INVENTORY = path.join(ROOT, 'docs', 'inventory');
const REVIEW_LINE = /^\*Last reviewed( \(whole system\))?: (not yet|\d{4}-\d{2}-\d{2})\*$/;
const DEFAULT_LIMIT = 30;

function gitLines(...args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).split('\n');
}

function lastChanges() {
  const dates = new Map();
  let date = '';
  for (const line of gitLines('log', '--no-merges', '--format=@%ad', '--date=short', '--name-only')) {
    if (line.startsWith('@')) date = line.slice(1);
    else if (line && !dates.has(line)) dates.set(line, date);
  }
  return dates;
}

// One entry per `###` group under `## Elements`, with the tracked files its table names.
// A bare file name counts when exactly one tracked file has it.
function parseInventory(text, tracked) {
  const byName = new Map();
  for (const file of tracked) {
    const name = file.slice(file.lastIndexOf('/') + 1);
    byName.set(name, byName.has(name) ? null : file);
  }
  const groups = [];
  let system = null;
  let group = null;
  let inElements = false;
  for (const line of text.split(/\r?\n/)) {
    const review = line.match(REVIEW_LINE);
    if (review) {
      const value = review[2] === 'not yet' ? null : review[2];
      if (review[1]) system = value;
      else if (group) group.reviewed = value;
    } else if (line.startsWith('## ')) {
      inElements = line === '## Elements';
      group = null;
    } else if (inElements && line.startsWith('### ')) {
      group = { title: line.slice(4), reviewed: null, files: new Set() };
      groups.push(group);
    } else if (group && line.startsWith('|')) {
      for (const [, token] of line.matchAll(/`([^`]+)`/g)) {
        const file = tracked.has(token) ? token : byName.get(token);
        if (file) group.files.add(file);
      }
    }
  }
  for (const item of groups) {
    if (system && (!item.reviewed || system > item.reviewed)) item.reviewed = system;
  }
  return groups;
}

// Tests and docs say nothing about how old a feature is, unless the group has nothing else.
function describe(group, changes) {
  const code = [...group.files].filter((file) => !/^(tests|docs)\//.test(file));
  const files = code.length ? code : [...group.files];
  const dates = files.map((file) => changes.get(file)).filter(Boolean).sort();
  return {
    ...group,
    files,
    typical: dates[Math.floor(dates.length / 2)] || '',
    newest: dates.at(-1) || '',
    changedSince: group.reviewed ? dates.filter((date) => date > group.reviewed).length : dates.length,
  };
}

// Never reviewed, then changed since review, then up to date; the oldest code first in each.
function order(left, right) {
  const rank = (item) => (!item.reviewed ? 0 : item.changedSince ? 1 : 2);
  return rank(left) - rank(right)
    || (left.typical || '9').localeCompare(right.typical || '9')
    || left.system.localeCompare(right.system)
    || left.title.localeCompare(right.title);
}

function inventoryFiles() {
  return fs.readdirSync(INVENTORY, { recursive: true })
    .map((name) => name.split(path.sep).join('/'))
    .filter((name) => name.endsWith('.md') && !name.endsWith('README.md') && !name.startsWith('catalogs/'))
    .sort();
}

function main(argv = process.argv.slice(2)) {
  const option = (name) => argv.find((item) => item.startsWith(`--${name}=`))?.split('=')[1];
  const only = option('system');
  const files = inventoryFiles().filter((name) => !only || name === `${only}.md`);
  if (!files.length) {
    console.error(`no inventory named ${only}; use a name such as chat-and-sessions or ui-ux/chat`);
    return 2;
  }
  const tracked = new Set(gitLines('ls-files').filter(Boolean));
  const changes = lastChanges();
  const rows = files.flatMap((name) => parseInventory(fs.readFileSync(path.join(INVENTORY, name), 'utf8'), tracked)
    .map((group) => ({ system: name.slice(0, -3), ...describe(group, changes) })))
    .sort(order);
  const limit = argv.includes('--all') ? rows.length : Number(option('limit')) || DEFAULT_LIMIT;
  const never = rows.filter((row) => !row.reviewed).length;
  const stale = rows.filter((row) => row.reviewed && row.changedSince).length;
  console.log(`${rows.length} groups: ${never} never reviewed, ${stale} changed since their review, `
    + `${rows.length - never - stale} up to date\n`);
  console.log('reviewed    code mostly from  newest change  files changed since  group');
  for (const row of rows.slice(0, limit)) {
    console.log(`${(row.reviewed || 'not yet').padEnd(10)}  ${(row.typical || '-').padEnd(16)}  `
      + `${(row.newest || '-').padEnd(13)}  ${String(row.changedSince).padStart(4)} of ${String(row.files.length).padEnd(4)}`
      + `         ${row.system} > ${row.title}`);
  }
  return 0;
}

if (require.main === module) process.exitCode = main();

module.exports = { describe, inventoryFiles, order, parseInventory };
