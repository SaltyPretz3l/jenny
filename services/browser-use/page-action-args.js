'use strict';

/**
 * Argument checks for the browser-use action layer (row 114). Each throws InvalidArguments
 * with a message written for the model; page-actions turns that into an invalid_arguments result.
 */

const { MAX_TYPE_TEXT_LENGTH, normalizePressKey } = require('../browser-interaction-utils');
const { MAX_URL_LENGTH, withDefaultScheme } = require('./url-guard');

// One reference, as the outline prints it ([r12]) or bare (r12); spaces around it are ignored.
const REF_PATTERN = /^(?:\[(r[0-9]{1,12})\]|(r[0-9]{1,12}))$/;
const MAX_QUERY_LENGTH = 200;
const WAIT_MIN_SECONDS = 0.5;
const WAIT_MAX_SECONDS = 10;
const WAIT_DEFAULT_SECONDS = 2;

class InvalidArguments extends Error {}

function requireRef(value) {
  const match = typeof value === 'string' ? REF_PATTERN.exec(value.trim()) : null;
  if (!match) {
    throw new InvalidArguments('ref must be exactly one reference from the latest page outline, such as r12 (brackets as printed, [r12], are fine).');
  }
  return match[1] || match[2];
}

function requireUrl(value) {
  const url = typeof value === 'string' ? value.trim() : '';
  if (!url || url.length > MAX_URL_LENGTH) {
    throw new InvalidArguments(`url must be a full http:// or https:// address of 1 to ${MAX_URL_LENGTH} characters, or one of back, forward, reload.`);
  }
  return withDefaultScheme(url);
}

function requireQuery(value) {
  const query = typeof value === 'string' ? value.trim() : '';
  if (!query || query.length > MAX_QUERY_LENGTH) {
    throw new InvalidArguments(`query must be 1 to ${MAX_QUERY_LENGTH} characters.`);
  }
  return query;
}

function requireText(value, field) {
  if (typeof value !== 'string' || value.length > MAX_TYPE_TEXT_LENGTH) {
    throw new InvalidArguments(`${field} must be text of at most ${MAX_TYPE_TEXT_LENGTH} characters.`);
  }
  return value;
}

function oneOf(value, allowed, fallback, field) {
  if (value === undefined) return fallback;
  if (!allowed.includes(value)) throw new InvalidArguments(`${field} must be ${allowed.join(' or ')}.`);
  return value;
}

function waitSeconds(value) {
  if (value === undefined) return WAIT_DEFAULT_SECONDS;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < WAIT_MIN_SECONDS || value > WAIT_MAX_SECONDS) {
    throw new InvalidArguments(`seconds must be a number from ${WAIT_MIN_SECONDS} to ${WAIT_MAX_SECONDS}.`);
  }
  return value;
}

function optionalRef(value) {
  return value === undefined ? undefined : requireRef(value);
}

function requireKey(value) {
  try {
    return normalizePressKey(value);
  } catch (error) {
    throw new InvalidArguments(error.message);
  }
}

module.exports = {
  InvalidArguments, WAIT_DEFAULT_SECONDS, oneOf, optionalRef, requireKey, requireQuery, requireRef, requireText, requireUrl, waitSeconds,
};
