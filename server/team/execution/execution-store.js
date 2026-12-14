'use strict';

// Row 145 E1: the team host owner's two execution switches, kept in a host-owned profile document
// (`<profile>/team-execution/settings.json`), not in the host config (its mount may be read-only and the desktop rewrites
// it at each launch). `config.team.execution`, when present, seeds the document the first time only; the document wins
// afterwards.
//
// Fail closed: an unparsable document, a newer `schema_version`, a document with dependency prepare on and commands off,
// one over 16 KiB, a link or any other shape reads as BOTH OFF, and the file is set aside once
// (`settings.refused-<ms>.json`, the way project-doc-store.js sets a refused file aside). A read that fails for a moment
// (a busy disk) reads as both off for this run, and is never set aside.
//
// `leftover` (bounded, 64, newest kept) holds the ids of projects deleted while Docker could not be reached: the next
// reconcile removes their mirror and dependency volumes, then drops them from the list. Writes are atomic (temp file,
// fsync, rename: services/host/durable-json.js). Logs carry reason words and counts only, never a path.

const fs = require('node:fs');
const path = require('node:path');

const { hostFailure } = require('../../api-contract');
const { logCode, writeText } = require('../../../services/host/durable-json');
const { isId } = require('../ids');
const { isProjectId } = require('../member-schema');
const { readDocument } = require('../project-doc-store');
const { safeLogger } = require('../safe-logger');

const EXECUTION_DIR = 'team-execution';
const SETTINGS_FILE = 'settings.json';
const SCHEMA_VERSION = 1;
const MAX_BYTES = 16 * 1024;
const LEFTOVER_MAX = 64;
const KEYS = Object.freeze(['schema_version', 'enabled', 'allow_dep_prepare', 'leftover', 'updated_by', 'updated_at']);
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const REASON = /^[a-z_]{1,100}$/u;
// A dependency report's states (the project page's Dependencies row, TEAM_DOCKER_CONTROL_SPEC 3.2).
const DEPS_STATES = Object.freeze(['none', 'running', 'ready', 'stale', 'failed']);

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.getPrototypeOf(value) === Object.prototype;
const isMemberId = (value) => isId('member', value);

function validDocument(doc) {
  if (!isPlainObject(doc) || Object.keys(doc).length !== KEYS.length || !KEYS.every((key) => Object.hasOwn(doc, key))) return false;
  if (doc.schema_version !== SCHEMA_VERSION || typeof doc.enabled !== 'boolean' || typeof doc.allow_dep_prepare !== 'boolean') return false;
  if (doc.allow_dep_prepare && !doc.enabled) return false;
  if (!Array.isArray(doc.leftover) || doc.leftover.length > LEFTOVER_MAX || !doc.leftover.every(isProjectId)
    || new Set(doc.leftover).size !== doc.leftover.length) return false;
  return (doc.updated_by === null && doc.updated_at === null)
    || (isMemberId(doc.updated_by) && typeof doc.updated_at === 'string' && ISO.test(doc.updated_at));
}

const offDocument = () => ({ schema_version: SCHEMA_VERSION, enabled: false, allow_dep_prepare: false, leftover: [],
  updated_by: null, updated_at: null });

// A seed from `config.team.execution` ({ enabled, allowDepPrepare }); anything else, or prepare without commands, is off.
function seedDocument(seed) {
  if (!isPlainObject(seed) || seed.enabled !== true) return null;
  const allow = seed.allowDepPrepare === true;
  return { ...offDocument(), enabled: true, allow_dep_prepare: allow };
}

/** A project's dependency report for the settings read: closed words, a time (epoch ms, as dep-prepare.js keeps it) and a member id, or none. */
function depsView(raw) {
  const none = { state: 'none', prepared_at: null, prepared_by: null, reason: null };
  if (!isPlainObject(raw) || !DEPS_STATES.includes(raw.state)) return none;
  return {
    state: raw.state,
    prepared_at: Number.isSafeInteger(raw.prepared_at) && raw.prepared_at >= 0 ? raw.prepared_at : null,
    prepared_by: isMemberId(raw.prepared_by) ? raw.prepared_by : null,
    reason: typeof raw.reason === 'string' && REASON.test(raw.reason) ? raw.reason : null,
  };
}

function createExecutionStore({ profileDir, seed, logger = null, clock = Date.now } = {}) {
  if (typeof profileDir !== 'string' || !profileDir) throw new TypeError('createExecutionStore requires profileDir.');
  const log = safeLogger(logger);
  const directory = path.join(profileDir, EXECUTION_DIR);
  const file = path.join(directory, SETTINGS_FILE);
  let held = null;

  function setAside(reason) {
    try {
      fs.renameSync(file, path.join(directory, `settings.refused-${clock()}.json`));
    } catch (error) {
      log('WARN', 'team_execution.settings_set_aside_failed', { reason: logCode(error) });
      return false;
    }
    log('WARN', 'team_execution.settings_set_aside', { reason });
    return true;
  }

  function persist(doc) {
    try {
      writeText(file, JSON.stringify(doc));
    } catch (error) {
      log('WARN', 'team_execution.settings_write_failed', { reason: logCode(error) });
      return false;
    }
    held = doc;
    return true;
  }

  function load() {
    let setAsideNow = false;
    let got;
    try {
      got = readDocument({ file, maxBytes: MAX_BYTES, validate: (doc) => (validDocument(doc) ? { ok: true } : { ok: false, reason: 'shape_invalid' }),
        setAside: (reason) => { setAsideNow = true; return setAside(reason); },
        log: (event, fields) => log('WARN', `team_execution.settings_${event}`, fields) });
    } catch {
      got = { ok: false };
    }
    if (!got.ok || setAsideNow) return offDocument();
    if (got.doc) return got.doc;
    // Absent: the seed, written once so that the document wins from now on; no seed (or an off one) writes nothing.
    const seeded = seedDocument(seed);
    if (!seeded) return offDocument();
    if (!persist(seeded)) log('WARN', 'team_execution.settings_seed_unsaved', {});
    return seeded;
  }

  /** The document now: a copy, never the held object. */
  function read() {
    if (!held) held = load();
    return { ...held, leftover: [...held.leftover] };
  }

  /** The two switches by `updatedBy`, leftover kept. Answers { ok: true } or team_execution_write_failed. */
  function write({ enabled, allow_dep_prepare: allow, updated_by: updatedBy }) {
    const next = { ...read(), enabled: enabled === true, allow_dep_prepare: allow === true && enabled === true,
      updated_by: updatedBy, updated_at: new Date(clock()).toISOString() };
    if (!validDocument(next) || !persist(next)) return hostFailure('persistence', 'team_execution_write_failed', '', true);
    return { ok: true };
  }

  function writeLeftover(leftover) {
    const next = { ...read(), leftover };
    return validDocument(next) && persist(next) ? { ok: true } : hostFailure('persistence', 'team_execution_write_failed', '', true);
  }

  /** Records a deleted project's id for the next reconcile (newest kept, at most 64). */
  function addLeftover(projectId) {
    if (!isProjectId(projectId)) return hostFailure('invalid', 'team_execution_invalid');
    const current = read().leftover.filter((id) => id !== projectId);
    current.push(projectId);
    const dropped = Math.max(0, current.length - LEFTOVER_MAX);
    if (dropped) log('WARN', 'team_execution.leftover_dropped', { count: dropped });
    return writeLeftover(current.slice(dropped));
  }

  function removeLeftover(projectIds) {
    const gone = new Set(projectIds);
    const current = read().leftover;
    const kept = current.filter((id) => !gone.has(id));
    return kept.length === current.length ? { ok: true } : writeLeftover(kept);
  }

  return Object.freeze({ directory, file, read, write, addLeftover, removeLeftover });
}

module.exports = { DEPS_STATES, EXECUTION_DIR, LEFTOVER_MAX, createExecutionStore, depsView };
