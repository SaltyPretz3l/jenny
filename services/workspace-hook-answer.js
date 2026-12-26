'use strict';
// Row 244 project hooks: what a hook's exit code and output mean. Pure parsing, and the
// output is untrusted: a closed shape only, and anything else is a failed hook. Exit code 2
// is not a deny (H3): Python exits 2 when its script is missing.

const MAX_REASON_CHARS = 500;
const MAX_NOTE_CHARS = 2000;
// Every control character except newline and tab.
const CONTROL_RE = /[^\P{Cc}\n\t]/gu;

// Cut on a code point, never inside a surrogate pair.
function clean(text, max) {
  return Array.from(text.replace(CONTROL_RE, '')).slice(0, max).join('');
}

function answer(kind, { reason = '', note = '', code = '' } = {}) {
  return { kind, reason, note, code };
}

const badAnswer = () => answer('failed', { code: 'bad_answer' });

function parseObject(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch (_error) {
    return null;
  }
}

function onlyKeys(value, allowed) {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function decisionAnswer(value) {
  const { decision, reason = '' } = value;
  if (decision === 'allow') return onlyKeys(value, ['decision']) ? answer('allow') : badAnswer();
  if ((decision !== 'deny' && decision !== 'ask') || typeof reason !== 'string'
    || !onlyKeys(value, ['decision', 'reason'])) return badAnswer();
  return answer(decision, { reason: clean(reason, MAX_REASON_CHARS) });
}

function noteAnswer(event, value) {
  if (typeof value.note !== 'string' || !onlyKeys(value, ['note'])) return badAnswer();
  return event === 'turn_end' ? answer('none') : answer('note', { note: clean(value.note, MAX_NOTE_CHARS) });
}

function parseHookAnswer({ event, exitCode, stdout } = {}) {
  if (exitCode !== 0) return answer('failed', { code: 'exit_code' });
  const text = String(stdout ?? '').trim();
  if (!text) return answer(event === 'pre_tool' ? 'allow' : 'none');
  const value = parseObject(text);
  if (!value) return badAnswer();
  return event === 'pre_tool' ? decisionAnswer(value) : noteAnswer(event, value);
}

module.exports = { MAX_NOTE_CHARS, parseHookAnswer };
