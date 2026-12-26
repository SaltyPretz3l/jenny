'use strict';

// What a phone with Full control does with this PC itself (row 277, G2 and G3): Full Auto in the Jenny chat, the
// browser and the mouse and keyboard for one chat, and the latest picture of what Jenny is using. The switches and the
// armed state stay where Desktop keeps them; nothing is stored here.
const crypto = require('node:crypto');
const { remoteError } = require('./remote-errors');
const { liveStreamId } = require('./remote-turn-adapter');
const { forcedLocalInference } = require('../backend/api-provider-sidecar-config');
const { blockedBy } = require('../backend/computer-use-tool-gate');
const { SURFACE_FAMILIES } = require('../tools/tool-surface-families');

const FAMILIES = Object.freeze({ computer: 'computer_use', browser: 'browser_use' });
// `local_browser` is an old word of the stored map that no menu shows.
const CHAT_FAMILIES = Object.freeze(SURFACE_FAMILIES.map((family) => family.id).filter((id) => !Object.values(FAMILIES).includes(id)));
const PICTURE_MAX_BYTES = 6 * 1024 * 1024;

function createRemotePcAdapter({ backendService, sessionAccess, isScreenLocked = () => false, platform = process.platform } = {}) {
  if (!backendService || !sessionAccess) throw new TypeError('the PC adapter needs the backend and session access');

  function primaryId() {
    try { return String(backendService.primaryChatControls?.primarySessionId?.() || ''); } catch { return ''; }
  }

  // { available, armed } for the Jenny chat, or null for any other: Full Auto exists nowhere else.
  function fullAutoState(sessionId) {
    if (!sessionId || sessionId !== primaryId()) return null;
    try {
      const state = backendService.primaryFullAuto?.getState?.();
      return state ? { available: state.available === true, armed: state.armed === true } : null;
    } catch {
      return null;
    }
  }

  // The same gates Desktop's own switches are greyed by, so a phone never offers what the turn would not get.
  function available(tool) {
    try {
      if ((backendService.configService?.getChatUiState?.()?.safetyMode || 'normal') !== 'normal') return false;
      if (tool === 'browser') {
        return backendService.featureFlags?.tools_browser_use_enabled === true && Boolean(backendService.toolExecutor?.browserUse)
          && !forcedLocalInference(backendService);
      }
      return platform === 'win32' && backendService.featureFlags?.tools_computer_use_enabled === true
        && Boolean(backendService.toolExecutor?.computerUse) && blockedBy(backendService, { engine: false }) === null;
    } catch {
      return false;
    }
  }

  function pcTools(summary) {
    const read = (tool) => ({ on: summary?.tool_category_overrides?.[FAMILIES[tool]] === true, available: available(tool) });
    return { computer: read('computer'), browser: read('browser'), locked: isScreenLocked() };
  }

  // The other kinds of tools of one chat, as Desktop's composer lists them: on unless the chat switched them off.
  function chatSwitches(summary) {
    return Object.fromEntries(CHAT_FAMILIES.map((family) => [family, summary?.tool_category_overrides?.[family] !== false]));
  }

  // Desktop replaces the whole map of a chat's switches, so the ones not named here are carried over.
  function switchesFor(summary, wanted = {}, switches = {}) {
    const overrides = { ...(summary?.tool_category_overrides || {}), ...switches };
    for (const [tool, family] of Object.entries(FAMILIES)) {
      if (wanted[tool] === undefined) continue;
      if (wanted[tool] === true && !available(tool)) throw remoteError('invalid_request', 'tool_unavailable');
      overrides[family] = wanted[tool];
    }
    return overrides;
  }

  async function arm(_actor, params, { authority }) {
    const summary = sessionAccess.requireVisible(params.session_id);
    const state = fullAutoState(summary.id);
    if (!state || !state.available) throw remoteError('invalid_request', 'full_auto_unavailable');
    if (summary.run_mode !== 'auto') {
      let updated = null;
      try { updated = await backendService.setSessionPreferences(summary.id, { run_mode: 'auto' }); } catch { /* refused below */ }
      if (!updated) throw remoteError('not_reachable', 'backend');
    }
    const answer = backendService.primaryFullAuto.arm();
    if (answer?.armed !== true) throw remoteError('invalid_request', 'full_auto_unavailable');
    if (state.armed !== true) {
      // Turned off and on again since, it is the owner's own or another phone's, and stays.
      const mine = backendService.primaryFullAuto.currentArming();
      authority.armedFullAuto(() => {
        if (backendService.primaryFullAuto.currentArming() === mine) backendService.primaryFullAuto.disarm('remote_ended');
      });
    }
    return { preferences: { run_mode: 'auto', full_auto: { available: true, armed: true } } };
  }

  // Any paired phone may end it: like Stop, it only takes power away.
  function disarm(_actor, params) {
    const summary = sessionAccess.requireVisible(params.session_id);
    if (!fullAutoState(summary.id)) throw remoteError('invalid_request', 'full_auto_unavailable');
    backendService.primaryFullAuto.disarm('remote');
    return { full_auto: { ...fullAutoState(summary.id), armed: false } };
  }

  async function browserPicture(sessionId) {
    const shot = await backendService.toolExecutor?.browserUse?.peek?.()?.capture?.(sessionId);
    return shot?.ok === true && /^data:image\/(?:jpeg|png);base64,/.test(String(shot.data_url || '')) ? shot.data_url : '';
  }

  function computerPicture(sessionId) {
    const shot = backendService.toolExecutor?.computerUse?.peek?.()?.lastPicture?.(sessionId);
    return shot?.buffer?.length ? `data:image/png;base64,${shot.buffer.toString('base64')}` : '';
  }

  // The program Jenny is using, else the page she has open in this chat. No `tag`: nothing to see. A `tag` with no
  // `picture`: the phone has it already.
  async function picture(_actor, params) {
    const summary = sessionAccess.requireVisible(params.session_id);
    const on = pcTools(summary);
    let kind = 'computer';
    let data = '';
    try {
      if (on.computer.on) data = computerPicture(summary.id);
      if (!data && on.browser.on) {
        kind = 'browser';
        data = await browserPicture(summary.id);
      }
    } catch {
      data = '';
    }
    if (data.length > PICTURE_MAX_BYTES) data = '';
    // The chat may have been locked down while the picture was taken.
    sessionAccess.requireVisible(params.session_id);
    const tag = data ? crypto.createHash('sha1').update(data).digest('hex') : '';
    return { kind: data ? kind : '', tag, picture: tag === params.seen ? '' : data, locked: on.locked };
  }

  const handlers = Object.freeze({ 'full_auto.arm': arm, 'full_auto.disarm': disarm, 'pc.picture': picture });
  return Object.freeze({ handlers, fullAutoState, pcTools, chatSwitches, switchesFor });
}

// The PC's button on its notice: the turn of this chat stops, then the browser and the mouse and keyboard go off in it.
// It is the owner's own button, so it needs no running Remote Control (JB-578), and a chat no phone may see any more
// counts too; a deleted one has nothing to switch off.
async function endPcUse(backendService, sessionId) {
  const streamId = await liveStreamId(backendService, sessionId);
  try { if (streamId) backendService.cancelChatStream(streamId, 'user_cancel'); } catch { /* the switches still go off */ }
  const summary = backendService.sessionStore.getSessionSummary(sessionId);
  if (!summary) return;
  const off = Object.fromEntries(Object.values(FAMILIES).map((family) => [family, false]));
  await backendService.setSessionPreferences(sessionId, { tool_category_overrides: { ...(summary.tool_category_overrides || {}), ...off } });
  backendService.emitSessionsChanged?.({ session_ids: [sessionId] });
}

module.exports = { createRemotePcAdapter, endPcUse };
