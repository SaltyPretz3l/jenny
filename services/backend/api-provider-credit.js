'use strict';

// Pure helpers for the estimated credit left on an API-provider instance (row 166
// P2e). The API has no balance endpoint, so the owner types the credit the Console
// shows and Jenny subtracts what its own priced turns cost. The figure is a plain
// non-secret setting stored in the apiProviders config block; nothing here reads a
// key, touches the network or logs.

const MAX_CREDIT_USD = 1_000_000;
const MAX_SPENT_USD = 10_000_000;
const DEFAULT_WARN_USD = 5;
const { CLOUD_ERROR_CODES } = require('./error-codes');

// The sidecar's out-of-credit refusal (billing_error); a refusal with it zeroes the estimate.
const OUT_OF_CREDIT_CODE = CLOUD_ERROR_CODES.CREDIT_LOW;

const round2 = (value) => Math.round(value * 100) / 100;
const round6 = (value) => Math.round(value * 1e6) / 1e6;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isoOrNull = (value) => (
  typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value)) ? value : null
);

function boundedUsd(value, max) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max ? value : null;
}

// A dollar figure typed in Settings: a finite number in 0..1,000,000, kept to cents. Null when refused.
function creditUsdInput(value) {
  const usd = boundedUsd(value, MAX_CREDIT_USD);
  return usd === null ? null : round2(usd);
}

function normalizeCredit(raw) {
  if (!isObject(raw)) return null;
  const amountUsd = boundedUsd(raw.amountUsd, MAX_CREDIT_USD);
  const warnUsd = boundedUsd(raw.warnUsd, MAX_CREDIT_USD);
  const spentUsd = boundedUsd(raw.spentUsd, MAX_SPENT_USD);
  const setAt = isoOrNull(raw.setAt);
  const outAt = raw.outAt === null || raw.outAt === undefined ? null : isoOrNull(raw.outAt);
  if (amountUsd === null || warnUsd === null || spentUsd === null || !setAt) return null;
  if (raw.outAt !== null && raw.outAt !== undefined && !outAt) return null;
  return { amountUsd: round2(amountUsd), setAt, spentUsd: round6(spentUsd), warnUsd: round2(warnUsd), outAt };
}

// The renderer's view: the stored figures plus the estimate and whether it is under the warning level.
function publicCredit(credit) {
  if (!credit) return null;
  const estimateUsd = credit.outAt ? 0 : Math.max(0, round2(credit.amountUsd - credit.spentUsd));
  return { ...credit, estimateUsd, low: Boolean(credit.outAt) || estimateUsd <= 0 || estimateUsd < credit.warnUsd };
}

function newCredit({ amountUsd, warnUsd }, nowIso) {
  return { amountUsd, setAt: nowIso, spentUsd: 0, warnUsd, outAt: null };
}

// One recorded turn applied to a credit; returns the same object when nothing changes.
function creditAfterTurn(credit, turn, nowIso) {
  if (!credit || !isObject(turn)) return credit;
  const recordedMs = Date.parse(typeof turn.recordedAt === 'string' ? turn.recordedAt : nowIso);
  const at = Number.isFinite(recordedMs) ? recordedMs : Date.parse(nowIso);
  if (at < Date.parse(credit.setAt)) return credit;
  const cost = boundedUsd(turn.costDeltaUsd, MAX_SPENT_USD) || 0;
  const markOut = !credit.outAt && String(turn.errorCode || '').toUpperCase() === OUT_OF_CREDIT_CODE;
  if (cost === 0 && !markOut) return credit;
  return {
    ...credit,
    spentUsd: Math.min(MAX_SPENT_USD, round6(credit.spentUsd + cost)),
    outAt: markOut ? new Date(at).toISOString() : credit.outAt,
  };
}

module.exports = {
  DEFAULT_WARN_USD,
  MAX_CREDIT_USD,
  OUT_OF_CREDIT_CODE,
  creditAfterTurn,
  creditUsdInput,
  newCredit,
  normalizeCredit,
  publicCredit,
};
