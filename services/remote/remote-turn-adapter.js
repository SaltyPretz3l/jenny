'use strict';

// Sending, steering, stopping, pausing and resuming a personal chat's turn from
// a paired device (Remote Control, row 229), and with Full control sending an
// earlier message again (row 277).
//
// A send runs with the chat's stored settings (owner ruling R15): the start
// payload is built fresh from the stored session, never from anything the
// phone sent beyond its prompt and its own uploads, and nothing here changes
// the chat's run mode. Every operation first asks session access whether the
// chat exists for a paired device, and a stream to stop is looked up from that
// chat, so a phone cannot reach a chat it cannot see by guessing an id.
const crypto = require('node:crypto');
const { remoteError, isRemoteError } = require('./remote-errors');
const { PHONE_OFF_FAMILIES, usesDesktopOnlyFamily, mayDrivePc } = require('./remote-policy');
const { NO_AUTHORITY, PC_TOOLS, RAISES_RUN_MODE } = require('./remote-authority');
const { replayOfLatest, replayOfEdit } = require('./remote-replay');
const { assertChatStartIpcPayload } = require('../main/ipc-registration/chat-ipc');
const { isBusyOrUnknown } = require('./remote-session-access');
const { offerUserSteer } = require('../backend/user-steer-mid-turn');
const { normalizeRunMode } = require('../backend/session-preferences-patch');

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
const SWITCHES_MAX = 128;
const STEER_REFUSALS = Object.freeze({
  no_live_stream: ['stale_approval', 'no_live_turn'],
  over_budget: ['payload_too_large', 'steer_over_budget'],
  disabled: ['invalid_request', 'steer_unavailable'],
  unsupported: ['invalid_request', 'steer_unavailable'],
  invalid: ['invalid_request', undefined],
  transport_unavailable: ['not_reachable', 'backend'],
});

function idOrEmpty(value) {
  return typeof value === 'string' && ID_RE.test(value) ? value : '';
}

function storedString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

// The per-chat fields the backend takes from the start payload rather than the
// stored record, read from the stored record exactly as Desktop's composer
// does: the model pick (blank is Default), the reasoning effort, and whether
// the chat is in Plan (run mode `plan`, or the legacy plan_mode flag).
// Everything here comes from the stored chat, never from the phone. The
// backend learns a turn's approval mode only from this field, so a chat the
// owner left in Auto runs in Auto from the phone too (owner ruling R15); the
// phone can never set it, only inherit it.
function storedTurnFields(summary, drivesPc) {
  const runMode = String(summary.run_mode || '').trim().toLowerCase();
  return {
    approvalMode: runMode === 'auto' ? 'auto_run' : 'prompt',
    preferredModel: storedString(summary.preferred_model),
    reasoningEffort: storedString(summary.reasoning_effort),
    planMode: normalizeRunMode(summary.run_mode, { planModeFallback: summary.plan_mode === true }) === 'plan',
    toolPreferences: storedToolPreferences(summary, drivesPc),
  };
}

// The chat's own per-tool switches, sent the way the composer sends them: `{ families, connections }`.
// A turn that names no preference follows the chat's switch only for the families that are off by
// default, so without this a Web or Terminal switch the owner turned off would not bind a phone's turn
// (R5.2). Only boolean switches with a short name are carried, copied from the stored chat.
function storedSwitches(value) {
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [name, on] of Object.entries(value)) {
    if (typeof on !== 'boolean' || !name || name.length > 128) continue;
    out[name] = on;
    if (Object.keys(out).length >= SWITCHES_MAX) break;
  }
  return out;
}

// `drivesPc`: a phone with Full control passed its check, so the chat's browser and computer switches count too.
function storedToolPreferences(summary, drivesPc) {
  const families = storedSwitches(summary.tool_category_overrides);
  if (!drivesPc) for (const family of PHONE_OFF_FAMILIES) families[family] = false;
  return { families, connections: storedSwitches(summary.tool_connection_overrides) };
}

function runtimeReason(answer) {
  return typeof answer?.error?.reason === 'string' ? answer.error.reason : '';
}

async function liveStreamId(backendService, sessionId) {
  let state;
  try {
    state = typeof backendService.getActiveTurnState === 'function'
      ? await backendService.getActiveTurnState(sessionId) : null;
  } catch {
    state = null;
  }
  const fromState = idOrEmpty(state?.stream_id);
  if (fromState) return fromState;
  try {
    return idOrEmpty(backendService.sessionStore?.getActiveTurn?.(sessionId)?.stream_id);
  } catch {
    return '';
  }
}

function createRemoteTurnAdapter({
  backendService,
  sessionAccess,
  assets,
  now = Date.now,
  randomBytes = crypto.randomBytes,
  // Test seam: the desktop's own mid-turn steer entry.
  offerSteer = offerUserSteer,
  // Told about each accepted send, so the open desktop chat can show the prompt (R1.5).
  onTurnStarted = null,
} = {}) {
  if (!backendService) throw new TypeError('remote turns need the backend service');
  if (!sessionAccess) throw new TypeError('remote turns need session access');
  if (!assets || typeof assets.take !== 'function') throw new TypeError('remote turns need the asset store');

  const busy = (sessionId) => isBusyOrUnknown(backendService, sessionId, now());

  function noteTurn(turn) {
    try { onTurnStarted?.(turn); } catch { /* the echo is best-effort */ }
  }

  // What `take` saved for a turn that did not start is removed again (R5.2).
  function releaseSaved(attachments) {
    if (!attachments.length || typeof assets.release !== 'function') return;
    try { assets.release(attachments); } catch { /* the startup orphan sweep removes it */ }
  }

  // The chat a turn is about to run in, and whether it may use the tools that drive this PC.
  function open(params, authority) {
    const summary = sessionAccess.requireVisible(params.session_id);
    const full = authority.isFull();
    const drivesPc = full && usesDesktopOnlyFamily(summary);
    if (drivesPc) authority.demand(PC_TOOLS, summary.id);
    return { summary, full, drivesPc };
  }

  // A new message as the backend takes it: the chat's stored settings, the phone's words and its own uploads.
  async function prepare(actor, params, authority, { onlyIdle = false } = {}) {
    const { summary, full, drivesPc } = open(params, authority);
    const ids = Array.isArray(params.attachment_ids) ? params.attachment_ids : [];
    if (!params.text.trim() && ids.length === 0) throw remoteError('invalid_request', 'empty_prompt');
    if (onlyIdle && busy(summary.id)) throw remoteError('session_busy');
    const prepared = await assets.take(actor, ids, summary.id);
    const attachments = Array.isArray(prepared?.attachments) ? prepared.attachments : [];
    const appended = typeof prepared?.appendedText === 'string' ? prepared.appendedText : '';
    const payload = {
      sessionId: summary.id,
      prompt: `${params.text}${appended}`,
      ...storedTurnFields(summary, drivesPc),
      ...(attachments.length ? { attachments } : {}),
    };
    try {
      return { summary, full, drivesPc, attachments, payload: assertChatStartIpcPayload(payload) };
    } catch {
      releaseSaved(attachments);
      throw remoteError('not_reachable', 'backend');
    }
  }

  async function send(actor, params, { authority = NO_AUTHORITY } = {}) {
    const { summary, full, drivesPc, attachments, payload } = await prepare(actor, params, authority, { onlyIdle: true });
    return start(actor, { summary, drivesPc }, () => backendService.startChatStream(payload, { remoteControl: !full, remoteDevice: true }), () => releaseSaved(attachments));
  }

  async function start(actor, { summary, drivesPc }, begin, undo = () => {}) {
    let result;
    try {
      result = await begin();
    } catch (err) {
      undo();
      if (isRemoteError(err)) throw err;
      if (err && (err.code === 'session_busy' || err.category === 'session_busy')) throw remoteError('session_busy');
      throw remoteError('not_reachable', 'backend');
    }
    const started = {
      stream_id: idOrEmpty(result?.streamId || result?.identity?.streamId),
      turn_id: idOrEmpty(result?.identity?.turnId || result?.turnId),
      session_id: idOrEmpty(result?.sessionId) || summary.id,
    };
    const desktopOnlyFamiliesSuppressed = drivesPc ? [] : PHONE_OFF_FAMILIES.filter(
      (family) => summary.tool_category_overrides?.[family] === true
    );
    backendService._emitServiceLog?.('INFO', 'remote.chat.started', {
      sessionId: started.session_id,
      streamId: started.stream_id,
      turnId: started.turn_id,
      deviceId: idOrEmpty(actor?.device_id),
      desktopOnlyFamiliesSuppressed,
    });
    noteTurn({ sessionId: started.session_id, streamId: started.stream_id });
    return started;
  }

  // Sends an earlier message again. What came after it is replaced, as on Desktop, except where the replay is a message
  // of its own. Only a phone with Full control gets here.
  async function replay(actor, params, authority, find, refused) {
    const { summary, drivesPc } = open(params, authority);
    if (busy(summary.id)) throw remoteError('session_busy');
    let rows = [];
    try { rows = backendService.sessionStore.peekSessionMessages(summary.id); } catch { /* refused below */ }
    const found = find(Array.isArray(rows) ? rows : []);
    if (!found) throw remoteError('invalid_request', refused);
    const fields = storedTurnFields(summary, drivesPc);
    if (found.runMode === 'auto' && fields.approvalMode !== 'auto_run') authority.demand(RAISES_RUN_MODE);
    const payload = {
      sessionId: summary.id,
      prompt: found.prompt,
      ...fields,
      ...(found.runMode ? { approvalMode: found.runMode === 'auto' ? 'auto_run' : 'prompt', planMode: false } : {}),
      ...(found.images.length ? { attachments: found.images } : {}),
      ...(found.messageId ? { editedMessageId: found.messageId, failureRetry: found.failed } : {}),
    };
    let checked;
    try { checked = assertChatStartIpcPayload(payload, { requireEditedMessageId: Boolean(found.messageId) }); } catch { throw remoteError('not_reachable', 'backend'); }
    return start(actor, { summary, drivesPc }, () => (found.messageId
      ? backendService.editAndRegenerate(checked, { remoteDevice: true }) : backendService.startChatStream(checked, { remoteDevice: true })));
  }

  function edit(actor, params, { authority = NO_AUTHORITY } = {}) {
    return replay(actor, params, authority, (rows) => replayOfEdit(rows, params.message_id, params.text), 'cannot_edit');
  }

  function regenerate(actor, params, { authority = NO_AUTHORITY } = {}) {
    return replay(actor, params, authority, replayOfLatest, 'cannot_regenerate');
  }

  async function steer(actor, params, { authority = NO_AUTHORITY } = {}) {
    const summary = sessionAccess.requireVisible(params.session_id);
    if (usesDesktopOnlyFamily(summary)) authority.demand(PC_TOOLS, summary.id);
    const ids = Array.isArray(params.attachment_ids) ? params.attachment_ids : [];
    if (!params.text.trim() && ids.length === 0) throw remoteError('invalid_request', 'empty_prompt');
    const prepared = ids.length ? await assets.take(actor, ids, summary.id, { imagesOnly: true }) : null;
    const itemId = `outbox_remote_${randomBytes(12).toString('hex')}`;
    const attachments = Array.isArray(prepared?.attachments) ? prepared.attachments : [];
    let answer;
    try {
      answer = offerSteer(backendService, { sessionId: summary.id, itemId, prompt: params.text, attachments });
    } catch (err) {
      releaseSaved(attachments);
      throw err;
    }
    if (answer && answer.ok === true) return { accepted: true, item_id: itemId };
    releaseSaved(attachments);
    const [reason, detail] = STEER_REFUSALS[answer?.reason] || ['invalid_request', undefined];
    throw remoteError(reason, detail);
  }

  async function stop(actor, params) {
    const summary = sessionAccess.requireVisible(params.session_id);
    const streamId = await liveStreamId(backendService, summary.id);
    if (!streamId || (params.stream_id !== undefined && params.stream_id !== streamId)) {
      throw remoteError('stale_approval', 'no_live_turn');
    }
    let stopped;
    try {
      stopped = backendService.cancelChatStream(streamId, 'user_cancel');
    } catch {
      throw remoteError('not_reachable', 'backend');
    }
    if (stopped !== true) throw remoteError('stale_approval', 'no_live_turn');
    return { stopped: true };
  }

  function runtime() {
    const service = backendService.runtimeApplicationService;
    if (!service || typeof service.getWork !== 'function') throw remoteError('not_reachable', 'backend');
    return service;
  }

  // The work id the phone names must be a run of this chat, or it does not exist for the phone. A direct
  // lookup by work id (R5.2), so an old paused run is found however many newer runs the chat has.
  function assertWorkOfChat(service, sessionId, workId) {
    let answer;
    try {
      answer = service.getWork({ work_id: workId });
    } catch {
      throw remoteError('not_reachable', 'backend');
    }
    if (answer && answer.ok === true && answer.work && typeof answer.work === 'object') {
      if (answer.work.work_id === workId && answer.work.session_id === sessionId) return;
      throw remoteError('not_found');
    }
    // A work id the runtime does not know, or cannot read as an id, names no run of this chat.
    const reason = runtimeReason(answer);
    if (reason === 'runtime_work_not_found' || reason === 'runtime_work_request_invalid') throw remoteError('not_found');
    throw remoteError('not_reachable', 'backend');
  }

  // Whether the run was saved with the browser or the computer on, whatever the chat's switches say by now. An accepted
  // command has no tools of its own.
  function savedForPc(workId) {
    let input = null;
    try { input = backendService.sessionRuntime.store.get(workId).input; } catch { /* unknown counts as yes */ }
    return input?.kind !== 'command_proposal' && mayDrivePc(input?.request);
  }

  function runtimeRefusal(answer, verb) {
    const reason = runtimeReason(answer);
    if (reason === 'revision_conflict') return remoteError('stale_approval', 'revision');
    if (reason === `runtime_${verb}_request_invalid`) return remoteError('invalid_request');
    if (reason === 'runtime_unavailable' || !reason) return remoteError('not_reachable', 'backend');
    return remoteError('stale_approval', 'not_pausable');
  }

  function control(verb) {
    return async (actor, params, { authority = NO_AUTHORITY } = {}) => {
      const summary = sessionAccess.requireVisible(params.session_id);
      const service = runtime();
      if (typeof service[verb] !== 'function') throw remoteError('not_reachable', 'backend');
      assertWorkOfChat(service, summary.id, params.work_id);
      if (verb === 'resume' && (usesDesktopOnlyFamily(summary) || savedForPc(params.work_id))) authority.demand(PC_TOOLS, summary.id);
      let answer;
      try {
        answer = await service[verb]({ work_id: params.work_id, expected_revision: params.expected_revision });
      } catch {
        throw remoteError('not_reachable', 'backend');
      }
      if (!answer || answer.ok !== true) throw runtimeRefusal(answer, verb);
      const status = typeof answer.status === 'string' && /^[a-z_]{1,32}$/.test(answer.status)
        ? answer.status : (verb === 'pause' ? 'requested' : 'resumed');
      return { status };
    };
  }

  const handlers = Object.freeze({
    'chat.send': send,
    'chat.edit': edit,
    'chat.regenerate': regenerate,
    'chat.steer': steer,
    'chat.stop': stop,
    'chat.pause': control('pause'),
    'chat.resume': control('resume'),
  });

  return Object.freeze({
    handlers, prepare, releaseSaved, noteTurn,
  });
}

module.exports = { createRemoteTurnAdapter, liveStreamId };
