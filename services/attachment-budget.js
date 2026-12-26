'use strict';

// How much of the attached text one message carries: characters, the model's window, and bytes.

const {
  isAudioAttachment,
  isImageAttachment,
  isVideoAttachment,
} = require('./attachment-metadata');

const MAX_TOTAL_CHARS = 400_000;
// The sidecar refuses a message over 1 MiB (chat_message_validation.py). 400,000 characters of
// Chinese or Japanese are more than that, so the text also stops here; the rest is for the prompt.
const MAX_TOTAL_BYTES = 900_000;
const DEFAULT_CHARS_PER_TOKEN = 3.5;
const DEFAULT_REPLY_RESERVE_TOKENS = 2_048;
const TRUNCATION_MARKER = '\n...[truncated]';

// Never cut between the halves of a surrogate pair (an emoji): step back so it stays whole.
const wholeCharIndex = (text, index) => index - (/^[\uD800-\uDBFF][\uDC00-\uDFFF]$/.test(text.slice(index - 1, index + 1)) ? 1 : 0);

function sliceTextToBudget(value, limit) {
  const safeLimit = Math.max(0, Math.floor(limit));
  const marker = TRUNCATION_MARKER.slice(0, safeLimit);
  const source = String(value || '');
  const slice = source.slice(0, wholeCharIndex(source, Math.max(0, safeLimit - marker.length))).trimEnd();
  return {
    text: `${slice}${marker}`,
    deliveredSourceChars: slice.length,
  };
}

function truncateTextToLimit(value, limit) {
  return sliceTextToBudget(value, limit).text;
}

// How many characters of `text`, whole ones only, fit in `bytes` of UTF-8.
function charsWithinBytes(text, bytes) {
  if (Buffer.byteLength(text, 'utf8') <= bytes) return text.length;
  const encoded = Buffer.from(text, 'utf8');
  let end = Math.max(0, bytes);
  while (end > 0 && (encoded[end] & 0xc0) === 0x80) end -= 1;
  return encoded.toString('utf8', 0, end).length;
}

function resolveTokenBudgetChars(options = {}) {
  const windowTokens = Number(options.contextWindowTokens);
  if (!Number.isFinite(windowTokens) || windowTokens <= 0) {
    return { availableTokens: null, tokenCharLimit: null };
  }
  const instructionsTokens = Math.max(0, Number(options.instructionsTokens || 0) || 0);
  const historyTokens = Math.max(0, Number(options.historyTokens || 0) || 0);
  const toolsTokens = Math.max(0, Number(options.toolsTokens || 0) || 0);
  const replyReserveTokens = options.replyReserveTokens != null
    ? Math.max(0, Number(options.replyReserveTokens) || 0)
    : DEFAULT_REPLY_RESERVE_TOKENS;
  const charsPerToken = Number.isFinite(Number(options.charsPerToken)) && Number(options.charsPerToken) > 0
    ? Number(options.charsPerToken)
    : DEFAULT_CHARS_PER_TOKEN;
  const availableTokens = Math.max(
    0,
    Math.floor(windowTokens - instructionsTokens - historyTokens - toolsTokens - replyReserveTokens)
  );
  return {
    availableTokens,
    tokenCharLimit: Math.floor(availableTokens * charsPerToken),
  };
}

function budgetAttachmentEntries(entries, options = {}) {
  const configuredCharLimit = Math.max(Number(options.totalCharLimit ?? MAX_TOTAL_CHARS), 0);
  const { availableTokens, tokenCharLimit } = resolveTokenBudgetChars(options);
  const totalCharLimit = tokenCharLimit === null
    ? configuredCharLimit
    : Math.min(configuredCharLimit, tokenCharLimit);
  const accepted = [];
  const skipped = [];
  let remaining = totalCharLimit;
  let remainingBytes = MAX_TOTAL_BYTES;
  let usedChars = 0;

  const pushSkipped = (entry, startChar, fullChars, skippedReason) => {
    skipped.push({
      ...entry,
      deliveredChars: 0,
      totalChars: fullChars,
      omittedChars: Math.max(0, fullChars - startChar),
      deliveredRange: { startChar, endChar: startChar },
      hasRemaining: fullChars > startChar,
      skippedReason,
    });
  };
  const budgetReason = availableTokens !== null
    ? 'Model context window budget exhausted for attachments.'
    : 'Total attachment budget exhausted.';

  for (const entry of Array.isArray(entries) ? entries : []) {
    if (isImageAttachment(entry) || isAudioAttachment(entry) || isVideoAttachment(entry)) {
      accepted.push({ ...entry, budgetTruncated: false });
      continue;
    }

    const rawText = String(entry && entry.text ? entry.text : '');
    let startChar = Math.max(0, Math.floor(Number(entry?.startChar) || 0));
    if (startChar > 0 && entry?.offsetApplied !== true) startChar = wholeCharIndex(rawText, startChar);
    const fullChars = Math.max(rawText.length, Number(entry?.truncatedFromChars) || 0, Number(entry?.totalChars) || 0);
    const text = startChar > 0 && entry?.offsetApplied !== true
      ? rawText.slice(startChar)
      : rawText;
    const preTruncated = entry?.truncated === true && text.endsWith(TRUNCATION_MARKER);
    const rawSourceText = preTruncated ? text.slice(0, text.length - TRUNCATION_MARKER.length) : text;
    if (!text) {
      pushSkipped(entry, startChar, fullChars, 'Attachment content is empty.');
      continue;
    }
    if (remaining <= 0) {
      pushSkipped(entry, startChar, fullChars, budgetReason);
      continue;
    }

    const allowed = Math.min(remaining, charsWithinBytes(text, remainingBytes));
    if (text.length <= allowed) {
      const deliveredSourceChars = rawSourceText.length;
      const endChar = Math.min(fullChars, startChar + deliveredSourceChars);
      const omitted = Math.max(0, fullChars - endChar);
      accepted.push({
        ...entry,
        text,
        charCount: text.length,
        budgetTruncated: false,
        deliveredChars: deliveredSourceChars,
        totalChars: fullChars,
        omittedChars: omitted,
        deliveredRange: { startChar, endChar },
        hasRemaining: omitted > 0,
      });
      remaining -= text.length;
      remainingBytes -= Buffer.byteLength(text, 'utf8');
      usedChars += text.length;
      continue;
    }

    if (allowed <= TRUNCATION_MARKER.length) {
      pushSkipped(entry, startChar, fullChars, budgetReason);
      remaining = 0;
      continue;
    }

    const { text: truncatedText, deliveredSourceChars } = sliceTextToBudget(rawSourceText, allowed);
    const endChar = Math.min(fullChars, startChar + deliveredSourceChars);
    const omitted = Math.max(0, fullChars - endChar);
    accepted.push({
      ...entry,
      text: truncatedText,
      charCount: truncatedText.length,
      truncated: true,
      budgetTruncated: true,
      deliveredChars: deliveredSourceChars,
      totalChars: fullChars,
      omittedChars: omitted,
      deliveredRange: { startChar, endChar },
      hasRemaining: omitted > 0,
    });
    remaining = 0;
    usedChars += truncatedText.length;
  }

  return {
    accepted,
    skipped,
    usedChars,
    remainingChars: remaining,
    deliverySummary: {
      totalFiles: accepted.length + skipped.length,
      deliveredFiles: accepted.length,
      truncatedFiles: accepted.filter((item) => item.truncated === true || item.hasRemaining === true).length,
      skippedFiles: skipped.length,
      availableTokens,
      effectiveCharBudget: totalCharLimit,
      usedChars,
      remainingChars: remaining,
    },
  };
}

module.exports = {
  MAX_TOTAL_BYTES,
  MAX_TOTAL_CHARS,
  budgetAttachmentEntries,
  truncateTextToLimit,
};
