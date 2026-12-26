'use strict';

// What a waiting approval looks like to a phone (row 229, split out for row 277): the digest an answer is bound to, the
// exact text or diff, whether that was shown whole, and which standing rule Desktop's own card would offer. Pure
// readings of a stored card: nothing here settles one.
const crypto = require('node:crypto');
const { visibleInputDigest } = require('../backend/parked-approval-gate');
const { isPythonRequest } = require('../backend/chat-python-grant-gate');
const { NEVER_PERSIST_ALWAYS_ALLOW } = require('../tools/tool-permission-store');
const { CONTENT_FIELDS } = require('../tools/sensitive-write-input');
const { withoutUnshownInput, redactSecretLikeText, SENSITIVE_INPUT_KEY_RE, REDACTED_VALUE_TOKEN } = require('../backend/tool-loop-input-sanitization');
const { COMMAND_TOOLS: COMMAND_TOOL_NAMES, FILE_TOOLS: FILE_TOOL_NAMES } = require('./remote-policy');

const ZEROS = '0'.repeat(64);
const SHA256_HEX = /^[0-9a-f]{64}$/;
const RULE_TEXT_MAX = 200;
const CARD_FIELDS_MAX = 32;

function cutChars(value, max) {
  const chars = Array.from(String(value == null ? '' : value));
  return chars.length <= max ? chars.join('') : chars.slice(0, max).join('');
}

function sameDigest(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !SHA256_HEX.test(left) || !SHA256_HEX.test(right)) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
}

function safeInteger(value) {
  return Number.isSafeInteger(value) ? value : null;
}

// What the phone binds its answer to: the exact-approval hash the card was built
// from when the tool has one, else a digest of the visible input. A card whose
// exact text was too large to show is force-denied by the backend on approve,
// so it offers no Allow here either.
function liveDigest(pending) {
  const exact = pending?.exactApprovalSha256;
  if (typeof exact === 'string' && SHA256_HEX.test(exact)) return { digest: exact, allowable: true };
  try {
    const digest = visibleInputDigest(pending?.toolInput);
    if (!SHA256_HEX.test(digest)) return { digest: ZEROS, allowable: false };
    return { digest, allowable: !(pending?.exactApproval && pending.exactApproval.too_large === true) };
  } catch {
    return { digest: ZEROS, allowable: false };
  }
}

// A command or file card carries the exact text its digest binds, so the phone never allows over a
// cut summary or a short preview. `complete` is false when any field was cut or the text was too
// large to bind; then Allow is refused here and on the page, and the person answers on the PC.
const COMMAND_TOOLS = new Set(COMMAND_TOOL_NAMES);
const FILE_TOOLS = new Set(FILE_TOOL_NAMES);
const EXACT_FIELD_MAX = 8 * 1024;
const EXACT_FIELDS_MAX = 8;

// The counts a hidden change carries: bounded integers by name, nothing else.
function hiddenCounts(hidden) {
  const source = hidden && typeof hidden === 'object' ? hidden : {};
  const counts = { kind: source.kind === 'edit' ? 'edit' : 'write' };
  for (const name of ['lines', 'edits', 'removed_lines', 'added_lines']) {
    if (safeInteger(source[name]) !== null) counts[name] = source[name];
  }
  return counts;
}

function exactFacts(toolName, exact) {
  if (!COMMAND_TOOLS.has(toolName) && !FILE_TOOLS.has(toolName)) return null;
  if (!exact || exact.too_large === true || !Array.isArray(exact.fields)) return { fields: [], complete: false };
  return factsFrom(exact);
}

// Row 214 Q7: a credential file's contents are hidden on the card, so they are not sent to a phone either.
function openFields(exact) {
  return exact.fields.filter((field) => exact.sensitive !== true || !CONTENT_FIELDS.includes(field?.name));
}

function factsFrom(exact, maxFields = EXACT_FIELDS_MAX) {
  // Nothing shown is never whole.
  let complete = exact.fields.length > 0 && exact.fields.length <= maxFields;
  const sensitive = exact.sensitive === true;
  const fields = openFields(exact)
    .slice(0, maxFields).map((field) => {
      const text = String(field?.text ?? '');
      const cut = cutChars(text, EXACT_FIELD_MAX);
      if (cut.length !== text.length) complete = false;
      return { name: cutChars(String(field?.name || ''), 64), text: cut };
    });
  if (!fields.length) complete = false;
  return { fields, complete, ...(sensitive ? { sensitive: true, hidden: hiddenCounts(exact.hidden) } : {}) };
}

// R5.2 (security review): what a phone may allow is what it was shown whole. A command needs its
// whole exact text; a file change needs its whole diff or, without one, its whole exact text; any
// other tool needs a summary (or parked preview) that was not cut for the phone.
function shownWhole(toolName, exact, diff, textWhole = true) {
  if (COMMAND_TOOLS.has(toolName)) return Boolean(exact && exact.complete);
  if (FILE_TOOLS.has(toolName)) return Boolean((diff && !diff.truncated) || (exact && exact.complete));
  return textWhole === true;
}

function fits(value, max) {
  return Array.from(String(value == null ? '' : value)).length <= max;
}

// A file card shows one of the two: its diff when whole, else its exact text when whole, else the cut diff.
function fileView(toolName, diff, exact) {
  if (!FILE_TOOLS.has(toolName)) return { diff, exact };
  if (diff && !diff.truncated) return { diff, exact: null };
  if (exact && exact.complete) return { diff: null, exact };
  return { diff, exact };
}

function parkedDigest(row) {
  const sha = row?.exact_approval?.sha256;
  return typeof sha === 'string' && SHA256_HEX.test(sha) ? sha : null;
}

const change = (before, after) => `${before ?? ''} → ${after ?? ''}`;

// What Desktop's card says that the arguments do not: which site, which program, what a setting is now and would be.
// Each reader takes the object its card is built from (chat-stream-tool-approval.js `cardFields`).
const CARD_READERS = Object.freeze({
  computer_approval: (card) => [['program', card.program_name], ['program_path', card.program_path], ['asks', card.view_only ? `${card.kind}_view_only` : card.kind]],
  browser_approval: (card) => [['site', card.host], ['page', card.url], ['button', card.label]],
  settings_change_approval: (card) => (card.rows || []).map((row) => [row.label, change(row.before_label ?? row.before, row.after_label ?? row.after)]),
  schedule_change_approval: ({ before, after }) => ['label', 'instruction', 'cadence_text']
    .map((key) => [key, before && after && before[key] !== after[key] ? change(before[key], after[key]) : (after || before)?.[key]]),
  session_stop_approval: ({ target }) => [['chat', target?.title], ['project', target?.project_label]],
  session_message_approval: ({ destination }) => [['chat', destination?.title], ['project', destination?.project_label]],
});

function cardLines(cardFields) {
  const lines = [];
  for (const [key, read] of Object.entries(CARD_READERS)) {
    const card = cardFields?.[key];
    if (card && typeof card === 'object') lines.push(...read(card));
  }
  return lines.filter(([, text]) => text !== undefined && text !== null && text !== '').map(([name, text]) => ({ name: String(name), text: String(text) }));
}

// An argument with the secrets Desktop's own card hides hidden here too, but never shortened: a cut is said, not made.
function openValue(value, name = '') {
  if (SENSITIVE_INPUT_KEY_RE.test(name)) return REDACTED_VALUE_TOKEN;
  if (typeof value === 'string') return redactSecretLikeText(value);
  if (Array.isArray(value)) return value.map((entry) => openValue(entry));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, openValue(entry, key)]));
  return value;
}

function valueText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every((entry) => typeof entry === 'string')) return value.map((entry, index) => `${index + 1}. ${entry}`).join('\n');
  return JSON.stringify(value, null, 2);
}

// A tool that brings no exact text of its own: what its card says, then the arguments its digest binds, one field each.
function inputExact(pending) {
  return {
    fields: [...cardLines(pending?.cardFields), ...Object.entries(withoutUnshownInput(pending?.toolInput)).filter(([, value]) => value !== undefined)
      .map(([name, value]) => ({ name, text: valueText(openValue(value, name)) }))],
  };
}

// The whole text of a card, for a phone that reads it in parts: one field alone, or each one under its name.
function wholeText(exact) {
  const fields = openFields(exact);
  return fields.length === 1 ? String(fields[0].text ?? '')
    : fields.map((field) => `${field.name}:\n${String(field.text ?? '')}`).join('\n\n');
}

// The standing rule Desktop's own card offers for this call, in the shape its words need, or null when that card has no
// Always allow: a one-off tool, a chained command, a call an "Ask before" rule covers.
function standingRule(pending) {
  const toolName = String(pending?.toolName || '');
  if (!toolName || pending.oneOffOnly === true || NEVER_PERSIST_ALWAYS_ALLOW.has(toolName)) return null;
  const scope = pending.alwaysAllowScope;
  if (toolName === 'run_command') {
    if (scope?.kind === 'prefix') return { kind: 'prefix', text: cutChars(scope.prefix, RULE_TEXT_MAX) };
    return scope?.kind === 'exact' ? { kind: 'exact', text: '' } : null;
  }
  if (isPythonRequest(toolName, pending.toolInput)) return scope?.kind === 'chat' ? { kind: 'python', text: '' } : null;
  const path = pending.toolInput?.path ?? pending.toolInput?.file_path;
  if (typeof path === 'string' && path.trim()) return { kind: 'path', text: cutChars(path.trim(), RULE_TEXT_MAX) };
  return { kind: 'tool', text: toolName };
}

module.exports = {
  ZEROS, CARD_FIELDS_MAX, cutChars, sameDigest, safeInteger, liveDigest, parkedDigest, hiddenCounts, exactFacts, factsFrom, inputExact, wholeText,
  shownWhole, fits, fileView, standingRule,
};
