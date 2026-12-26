const { LOOP_PROTOCOL_ERROR_CODES } = require('./error-codes');
const { redactExactSecrets } = require('./exact-secret-redaction');
const { hideSensitiveWriteInput, isSensitiveWriteInput } = require('../tools/sensitive-write-input');

// Pure tool-input redaction and sanitization helpers with no service or session state.

const REDACTED_PATH_TOKEN = '[redacted:path]';
const REDACTED_VALUE_TOKEN = '[redacted]';
const MAX_TOOL_INPUT_JSON_CHARS = 2048;
const MAX_TOOL_INPUT_STRING_CHARS = 512;
const MAX_TOOL_INPUT_DEPTH = 6;
const MAX_TOOL_INPUT_OBJECT_KEYS = 64;
const MAX_TOOL_INPUT_ARRAY_ITEMS = 64;
const MAX_APPROVAL_POLICY_TEXT_CHARS = 120;
const MAX_APPROVAL_REASON_CHARS = 512;
// What the message store keeps of a saved tool call's approval; a clipped reason ends in '...'.
const SAVED_APPROVAL_TEXT_LIMITS = Object.entries({
  approval_id: 512,
  reason: MAX_APPROVAL_REASON_CHARS + 3,
  policy_scope: MAX_APPROVAL_POLICY_TEXT_CHARS,
  policy_consequence: MAX_APPROVAL_POLICY_TEXT_CHARS,
});
const WINDOWS_PATH_RE = /\b[A-Za-z]:[\\/][^\s"'`<>|]+/g;
const UNIX_PATH_RE = /(^|[\s(])\/[^\s"'`<>|]+/g;
// Platform parity: file:// URLs carry a host filesystem path on every OS, but
// WINDOWS_PATH_RE only caught the drive-letter form (file:///C:/…) while the
// POSIX form (file:///Users/…) sailed through. Handle the whole file URL
// first, normalized to the historical Windows presentation. The (?!\/) guard
// on the delimiter rule keeps scheme separators (https://…) legible; a
// path-shaped value elsewhere in a URL (e.g. ?redirect=/etc/passwd) still
// redacts, which errs on the private side. Quote characters sit in the
// delimiter class so JSON-quoted POSIX values match like their Windows twins.
const FILE_URL_RE = /\bfile:\/\/[^\s"'`<>|]+/gi;
const UNIX_PATH_AFTER_DELIMITER_RE = /(["':=,])\/(?!\/)[^\s"'`<>|]+/g;
const SENSITIVE_INPUT_KEY_RE = /(token|secret|password|api[_-]?key|authorization|auth[_-]?token|cookie)/i;
const SENSITIVE_ASSIGNMENT_RE = /((?:"|')?(?:token|secret|password|api[_-]?key|authorization|auth[_-]?token|cookie)(?:"|')?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,}]+)/gi;
const SENSITIVE_VALUE_RE = /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{12,})\b/g;
const BEARER_TOKEN_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi;

function redactPathLikeText(value) {
  const text = String(value || '');
  return text
    .replace(FILE_URL_RE, (match) => {
      const remainder = match.slice('file://'.length);
      const segments = remainder.split('/').filter(Boolean);
      if (segments.length && (/^[A-Za-z]:$/.test(segments[0]) || !remainder.startsWith('/'))) {
        segments.shift();
      }
      if (segments.length <= 1) return `file:///${REDACTED_PATH_TOKEN}`;
      const trailingSeparator = match.endsWith('/') ? '/' : '';
      const finalSegment = Array.from(segments.at(-1)).slice(0, 80).join('');
      return `file:///${REDACTED_PATH_TOKEN}/${finalSegment}${trailingSeparator}`;
    })
    .replace(WINDOWS_PATH_RE, (match) => {
      const trailingSeparator = /[\\/]$/.test(match) ? match.at(-1) : '';
      const path = trailingSeparator ? match.slice(0, -1) : match;
      const segments = path.slice(3).split(/[\\/]/).filter(Boolean);
      if (segments.length <= 1) return REDACTED_PATH_TOKEN;
      const separator = path[Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))];
      const finalSegment = Array.from(segments.at(-1)).slice(0, 80).join('');
      return `${REDACTED_PATH_TOKEN}${separator}${finalSegment}${trailingSeparator}`;
    })
    .replace(UNIX_PATH_RE, (match, prefix) => {
      const path = match.slice(prefix.length);
      const trailingSeparator = path.endsWith('/') && path.length > 1 ? '/' : '';
      const segments = path.split('/').filter(Boolean);
      if (segments.length <= 1) return `${prefix}${REDACTED_PATH_TOKEN}`;
      const finalSegment = Array.from(segments.at(-1)).slice(0, 80).join('');
      return `${prefix}${REDACTED_PATH_TOKEN}/${finalSegment}${trailingSeparator}`;
    })
    .replace(UNIX_PATH_AFTER_DELIMITER_RE, (match, prefix) => {
      const path = match.slice(prefix.length);
      const trailingSeparator = path.endsWith('/') && path.length > 1 ? '/' : '';
      const segments = path.split('/').filter(Boolean);
      if (segments.length <= 1) return `${prefix}${REDACTED_PATH_TOKEN}`;
      const finalSegment = Array.from(segments.at(-1)).slice(0, 80).join('');
      return `${prefix}${REDACTED_PATH_TOKEN}/${finalSegment}${trailingSeparator}`;
    });
}

function redactSecretLikeText(value) {
  // Bearer first: in `Authorization: Bearer <token>` the assignment rule would take the word and leave the token.
  return redactExactSecrets(String(value || ''))
    .replace(BEARER_TOKEN_RE, REDACTED_VALUE_TOKEN)
    .replace(SENSITIVE_ASSIGNMENT_RE, `$1"${REDACTED_VALUE_TOKEN}"`)
    .replace(SENSITIVE_VALUE_RE, REDACTED_VALUE_TOKEN);
}

// Paths AND secrets: for text that leaves the transcript (bridge
// errors, subagent report metadata).
function redactSensitiveLikeText(value) {
  return redactSecretLikeText(redactPathLikeText(value));
}

// The persisted transcript (tool rows, their inputs, approval reasons) keeps
// real absolute paths (HB-012, owner rule 2026-09-28): the timeline presents
// them and history replays them to the model, which copied a [redacted:path]
// placeholder back as a literal argument. Only secrets are redacted here;
// paths are anonymised when a transcript is exported
// (transcript-export-redaction.js).
function sanitizeToolSummary(value) {
  const redacted = redactSecretLikeText(value);
  return redacted.length > MAX_TOOL_INPUT_STRING_CHARS
    ? `${redacted.slice(0, MAX_TOOL_INPUT_STRING_CHARS)}...`
    : redacted;
}

function sanitizeApprovalPolicyText(value) {
  if (typeof value !== 'string') return '';
  const normalized = redactSensitiveLikeText(value).replace(/\s+/g, ' ').trim();
  return Array.from(normalized).slice(0, MAX_APPROVAL_POLICY_TEXT_CHARS).join('');
}

function sanitizeApprovalReason(value) {
  if (typeof value !== 'string') return '';
  // Bidi overrides and other format controls could reorder the sentence the
  // user is approving; the renderer strips them too, but a persisted reason
  // must already be clean.
  const normalized = redactSecretLikeText(value)
    .replace(/\s+/g, ' ')
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .trim();
  const characters = Array.from(normalized);
  return characters.length > MAX_APPROVAL_REASON_CHARS
    ? `${characters.slice(0, MAX_APPROVAL_REASON_CHARS).join('')}...`
    : normalized;
}

function defineSanitizedProperty(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function sanitizeToolInputValue(value, depth = 0) {
  if (depth >= MAX_TOOL_INPUT_DEPTH) {
    return '[truncated]';
  }
  if (typeof value === 'string') {
    const redacted = redactSecretLikeText(value);
    return redacted.length > MAX_TOOL_INPUT_STRING_CHARS
      ? `${redacted.slice(0, MAX_TOOL_INPUT_STRING_CHARS)}...`
      : redacted;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : 0;
  }
  if (typeof value === 'boolean' || value == null) {
    return value;
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_TOOL_INPUT_ARRAY_ITEMS)
      .map((entry) => sanitizeToolInputValue(entry, depth + 1));
  }
  if (typeof value === 'object') {
    const sanitized = {};
    let count = 0;
    for (const [entryKey, entryValue] of Object.entries(value)) {
      if (count >= MAX_TOOL_INPUT_OBJECT_KEYS) {
        break;
      }
      const normalizedKey = String(entryKey || '');
      if (!normalizedKey) {
        continue;
      }
      if (SENSITIVE_INPUT_KEY_RE.test(normalizedKey)) {
        defineSanitizedProperty(sanitized, normalizedKey, REDACTED_VALUE_TOKEN);
        count += 1;
        continue;
      }
      defineSanitizedProperty(
        sanitized,
        normalizedKey,
        sanitizeToolInputValue(entryValue, depth + 1)
      );
      count += 1;
    }
    return sanitized;
  }
  return String(value);
}

// Row 196: what a `computer` type step typed is seen during the turn only. Its input is the only `type` action
// without a `ref` (the browser's always names one), so the shape alone tells it apart.
const COMPUTER_TYPED_PLACEHOLDER = '[typed text not saved]';
// A `key` step's chord is dropped the same way: only `computer` names its key field `chord`.
const COMPUTER_CHORD_PLACEHOLDER = '[key not saved]';
function withoutComputerTypedText(source) {
  if (source.action === 'key' && typeof source.chord === 'string') return { ...source, chord: COMPUTER_CHORD_PLACEHOLDER };
  if (source.action !== 'type' || typeof source.text !== 'string' || source.ref !== undefined) return source;
  return { ...source, text: COMPUTER_TYPED_PLACEHOLDER };
}

// A call's arguments without what no card may show: a credential file's contents, and what was typed on the screen.
function withoutUnshownInput(input, sensitiveOptions = {}) {
  const plain = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  // Row 214 Q7: the stored row of a credential-file write never holds its contents. With `rootPath` a link
  // to such a file is seen too.
  return withoutComputerTypedText(isSensitiveWriteInput(plain, sensitiveOptions) ? hideSensitiveWriteInput(plain) : plain);
}

function buildPersistedToolInputSnapshot(input, sensitiveOptions = {}) {
  const sanitizedInput = sanitizeToolInputValue(withoutUnshownInput(input, sensitiveOptions));
  let inputJson;
  try {
    inputJson = JSON.stringify(sanitizedInput);
  } catch (_error) {
    inputJson = '{}';
  }
  if (inputJson.length > MAX_TOOL_INPUT_JSON_CHARS) {
    inputJson = JSON.stringify({
      truncated: true,
      preview: `${inputJson.slice(0, MAX_TOOL_INPUT_JSON_CHARS - 24)}...`,
    });
  }
  return {
    input: sanitizedInput && typeof sanitizedInput === 'object' && !Array.isArray(sanitizedInput)
      ? sanitizedInput
      : {},
    inputJson,
  };
}

function buildRedactedRawArgumentsPreview(rawArguments) {
  const preview = redactSecretLikeText(rawArguments);
  if (preview.length <= MAX_TOOL_INPUT_STRING_CHARS) {
    return preview;
  }
  return `${preview.slice(0, MAX_TOOL_INPUT_STRING_CHARS)}...`;
}

function buildInvalidToolArgumentsMessage(toolName, rawArguments) {
  const safeToolName = String(toolName || 'unknown_tool').trim() || 'unknown_tool';
  const safeRawArgumentsPreview = buildRedactedRawArgumentsPreview(rawArguments);
  return [
    `${LOOP_PROTOCOL_ERROR_CODES.INVALID_TOOL_CALL} Tool "${safeToolName}" was not executed because its arguments could not be parsed as JSON.`,
    `Arguments preview: ${safeRawArgumentsPreview || '(empty)'}`,
  ].join('\n');
}

function normalizeGeneratedArtifactsFromToolResult(result) {
  const entries = Array.isArray(result?.metadata?.generatedArtifacts)
    ? result.metadata.generatedArtifacts
    : [];
  return entries
    .filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry))
    .map((entry) => {
      return {
        artifact_id: String(entry.artifact_id || '').trim(),
        artifact_kind: String(entry.artifact_kind || '').trim(),
        title: String(entry.title || '').trim(),
        file_name: String(entry.file_name || '').trim(),
        display_path: String(entry.display_path || '').trim(),
        absolute_path: String(entry.absolute_path || '').trim() ? REDACTED_PATH_TOKEN : '',
        language: String(entry.language || '').trim(),
        mime_type: String(entry.mime_type || entry.mimeType || '').trim(),
        width: Math.max(Number(entry.width || 0), 0),
        height: Math.max(Number(entry.height || 0), 0),
        editable: entry.editable !== false,
        status: String(entry.status || 'available').trim(),
      };
    })
    .filter((entry) => (
      entry.artifact_id
      && entry.title
      && entry.file_name
      && entry.display_path
      && entry.absolute_path
    ));
}

// What a waiting approval asks and why, so a reopened chat can still say it. The sanitizers above
// ran when the call was built; this only bounds the fields and drops any other shape.
function boundSavedApprovalFields(toolCall) {
  const fields = {};
  for (const [key, limit] of SAVED_APPROVAL_TEXT_LIMITS) {
    const text = typeof toolCall[key] === 'string' ? toolCall[key].trim().slice(0, limit) : '';
    if (text) fields[key] = text;
  }
  if (toolCall.one_off_only === true) fields.one_off_only = true;
  return fields;
}

module.exports = {
  boundSavedApprovalFields,
  REDACTED_PATH_TOKEN,
  SENSITIVE_INPUT_KEY_RE,
  redactPathLikeText,
  redactSensitiveLikeText,
  redactSecretLikeText,
  sanitizeApprovalReason,
  sanitizeApprovalPolicyText,
  sanitizeToolSummary,
  sanitizeToolInputValue,
  buildPersistedToolInputSnapshot,
  withoutUnshownInput,
  REDACTED_VALUE_TOKEN,
  buildRedactedRawArgumentsPreview,
  buildInvalidToolArgumentsMessage,
  normalizeGeneratedArtifactsFromToolResult,
};
