'use strict';

// Row 247: rewrites an unsent chat draft more clearly with the loaded model, off the transcript.
// Never throws, never loads a model, never logs the draft or the rewrite: the renderer gets
// { ok, text } or { ok: false, reason, item? } and keeps the draft on every failure.

const { API_VERSION } = require('./sidecar-client');
const { requestRuntimeInference } = require('./backend-runtime-inference');
const { isSessionOfflineLockdownActive, loadedEngineIsLocal } = require('./session-lockdown-gate');
const { liveTeamSelection } = require('./team-engine-models');
const { forcedLocalInference } = require('./api-provider-sidecar-config');

const METHOD = 'prompt.enhance';
const MAX_DRAFT_CHARS = 4000; // sidecar/runtime/prompt_enhance.py MAX_DRAFT_CHARS
const REQUEST_ID = /^[\w-]{1,80}$/;
const BUSY_REASONS = new Set(['lane_capacity', 'downstream_capacity', 'runtime_unresolved_capacity']);
const running = new Map(); // requestId -> AbortController

const FILE_EXTENSIONS = 'js|mjs|cjs|jsx|ts|tsx|py|rs|go|rb|java|kt|c|h|cpp|hpp|cs|php|swift|sh|ps1|bat|cmd|sql|html|htm|css|scss|json|jsonl|yaml|yml|toml|ini|env|md|txt|csv|tsv|log|xml|pdf|docx?|xlsx?|pptx?|png|jpe?g|gif|svg|webp|mp[34]|wav|zip|exe|dll';
const MENTION = /(?<=^|[\s([{])@[^\s@]+/g;
// What a rewrite must carry over character for character, most specific first.
const KEPT = [
  /```[\s\S]*?```/g,
  /`[^`\n]+`/g,
  /https?:\/\/[^\s<>"')\]]+/gi,
  MENTION,
  new RegExp(`(?:[A-Za-z]:)?[\\w.\\\\/-]*[\\w-]\\.(?:${FILE_EXTENSIONS})(?![\\w])`, 'gi'),
  /"([^"\n]{1,400})"/g,
  /“([^”\n]{1,400})”/g,
];
const NUMBER = /\d(?:[\d.,:]*\d)?/g;
const trimEnd = (item) => (item.startsWith('```') ? item : item.replace(/[.,;:!?)\]}'"]+$/, ''));
const withoutThousands = (number) => number.replace(/,(?=\d{3}(?!\d))/g, '');
const numbersIn = (text) => [...text.matchAll(NUMBER)].map(([number]) => withoutThousands(number));
const LIST_MARKER = /^\s*\d+[.)]\s/gm;
const escapeRegExp = (text) => text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');

// Sending attaches an @file only when no path character follows its name (mentionTokenPresent in
// renderer-ide-mention-autocomplete.js), so a full stop put straight after one gets a space.
function detachMentions(draft, text) {
  return [...draft.matchAll(MENTION)].map(([match]) => trimEnd(match)).filter(Boolean)
    .reduce((out, item) => out.replace(new RegExp(`${escapeRegExp(item)}(?=\\.+(?:\\s|$))`, 'g'), '$& '), text);
}
function carries(rewrite, item) {
  return item.startsWith('@') ? new RegExp(`${escapeRegExp(item)}(?![\\w./\\\\-])`).test(rewrite) : rewrite.includes(item);
}

// The first thing the draft names exactly that the rewrite no longer has, or ''.
function findLostItem(draft, rewrite) {
  for (const pattern of KEPT) {
    for (const [match, quoted] of draft.matchAll(pattern)) {
      const item = trimEnd(quoted ?? match);
      if (item && !carries(rewrite, item)) return item;
    }
  }
  // A single digit may be spelled out ("3" to "three"), but not swapped for a number the draft does not have.
  const wanted = numbersIn(draft);
  const kept = numbersIn(rewrite.replace(LIST_MARKER, ''));
  const swapped = kept.some((number) => !wanted.includes(number));
  return wanted.find((number) => !kept.includes(number) && (number.length > 1 || swapped)) || '';
}

function notReadyReason(service) {
  if (!service?.sidecarClient) return 'not_ready';
  const phase = typeof service.sidecarManager?.getStatus === 'function'
    ? String(service.sidecarManager.getStatus()?.phase || '').trim().toLowerCase() : 'ready';
  if (phase !== 'ready') return 'not_ready';
  const loaded = service.currentStatus?.model_loaded === true || Boolean(String(service.currentModel || '').trim());
  return loaded ? '' : 'no_model';
}

// A draft goes only where its own chat would send it: an offline-only chat never reaches a remote
// engine, and a chat with a model of its own never reaches somebody else's cloud model.
function routeRefusal(service, sessionId) {
  if (liveTeamSelection(service)) return 'team_model';
  if (loadedEngineIsLocal(service)) return '';
  if (forcedLocalInference(service)) return 'no_model';
  const session = sessionId ? service.sessionStore?.getSession?.(sessionId) : null;
  if (isSessionOfflineLockdownActive(service.featureFlags, session)) return 'offline_chat';
  const preferred = String(session?.preferred_model || '').trim();
  return preferred && preferred !== String(service.currentModel || '').trim() ? 'other_model' : '';
}

function failureReason(error, signal) {
  if (signal.aborted || error?.reason === 'auxiliary_preempted') return 'cancelled';
  return BUSY_REASONS.has(error?.reason) ? 'busy' : 'failed';
}

function judge(draft, value) {
  const text = detachMentions(draft, String(value || '').trim());
  // Much longer than the draft: an answer, not a rewrite.
  if (!text || text.length > draft.length * 3 + 400) return { ok: false, reason: 'unusable' };
  if (text === draft) return { ok: true, text, unchanged: true };
  const item = findLostItem(draft, text);
  return item ? { ok: false, reason: 'lost_item', item: item.slice(0, 80) } : { ok: true, text };
}

async function enhancePrompt(service, payload, { requestInference = requestRuntimeInference } = {}) {
  const { requestId, sessionId, draft: raw } = payload || {};
  const draft = typeof raw === 'string' ? raw.trim() : '';
  if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId) || running.has(requestId)
    || !draft || draft.length > MAX_DRAFT_CHARS) return { ok: false, reason: 'invalid' };
  if (service?.featureFlags?.prompt_enhance === false) return { ok: false, reason: 'off' };
  const controller = new AbortController();
  running.set(requestId, controller);
  const startedAt = Date.now();
  let outcome;
  const chatId = typeof sessionId === 'string' ? sessionId : '';
  try {
    const refused = notReadyReason(service) || routeRefusal(service, chatId);
    // Preemptible: a send never waits for a rewrite.
    outcome = refused ? { ok: false, reason: refused } : judge(draft, (await requestInference(service, METHOD,
      { accept_version: API_VERSION, draft }, { cancelSignal: controller.signal, preemptible: true, usageSessionId: chatId }))?.text);
  } catch (error) {
    outcome = { ok: false, reason: failureReason(error, controller.signal) };
  } finally {
    running.delete(requestId);
  }
  service?._emitServiceLog?.(outcome.reason === 'failed' ? 'WARN' : 'INFO', 'prompt_enhance.finished', {
    outcome: outcome.reason || (outcome.unchanged ? 'unchanged' : 'rewritten'),
    draftChars: draft.length, elapsedMs: Date.now() - startedAt,
  });
  return outcome;
}

function cancelEnhancePrompt(requestId) {
  const controller = running.get(requestId);
  controller?.abort();
  return { ok: Boolean(controller) };
}

module.exports = { MAX_DRAFT_CHARS, cancelEnhancePrompt, enhancePrompt, findLostItem };
