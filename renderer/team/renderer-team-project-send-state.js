/* Team tab: whether a Project Chat's draft can go now, and where (Team UI/UX audit 4a, composer spec C2). One decision, pure: the
 * buttons' disabled state, their titles and accessible descriptions, the footer rule and every key path (Enter, Ctrl/Cmd+Enter, a
 * tagged Enter, the Board's single Send) read it, so nothing can be dispatched while its button is greyed.
 *
 * `s` is the box's state (renderer-team-project-conversation.js `boxState`): { role, connection ('' online, 'offline', 'reconnecting'),
 * busy (a send is out), empty (the draft is blank), staged (files waiting for Jenny), stagedWhy (why they cannot go yet, or ''), prefs
 * (null, or the conversation controls' { offline, reason, down }), gpu (null,
 * or { team } while nobody shares a GPU), jenny (the draft names `@Jenny`), board (the Board's column) } ->
 * { primary ('send' | 'ask': what Enter and the solid button do), send: { enabled, reason, code }, ask: { enabled, reason, code } }.
 *
 * A human post (Send) is held only by what concerns people: the role, the team's connection, a send already out, files (they go only
 * to Jenny) and an empty draft. An ask is held by those and by the model: a picked model offline or paused, a team default no ready PC
 * offers, nobody sharing a GPU (a list known to be empty), uploads under way. A GPU list not read yet holds nothing: it can stay unread
 * for good (a host without a pool answers `team_pool_unavailable`), so the host answers that ask. What typing cannot fix comes before
 * "Type a message first." */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTeamProjectSendState = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  // The draft stays in the box while the team is away; nothing is sent later on its own (the live suite expects no automatic post).
  const connectionWhy = (connection) => (connection === 'offline' ? jt('team.conv.offlineDraft', 'Offline. Your draft is here. Send it when the team reconnects.')
    : jt('team.conv.reconnectingDraft', 'Reconnecting. Your draft is here. Send it when the team is back.'));

  const open = { enabled: true, reason: '', code: '' };
  const held = (code, reason) => ({ enabled: false, reason, code });

  // What holds both actions, or null.
  function common(s) {
    if (s.role === 'reader') return held('reader', jt('settings.team.reason.projectReadOnly', 'You can read this project. Only its writers and admins can send.'));
    if (s.connection) return held('offline', connectionWhy(s.connection));
    if (s.busy) return held('busy', jt('team.conv.sendBusy', 'Sending…'));
    return null;
  }

  function askState(s) {
    const prefs = s.prefs || {};
    if (prefs.offline) return held('model', String(prefs.reason || ''));
    if (s.gpu) return held('nogpu', jt('team.conv.noGpu', 'Nobody is sharing a GPU with {team} right now, so Jenny cannot answer here yet.', { team: s.gpu.team }));
    if (prefs.down) return held('down', jt('team.channelBox.downReason', 'The team’s model is not available now: pick another.'));
    if (!s.board && s.stagedWhy) return held('uploads', s.stagedWhy);
    return s.empty ? held('empty', jt('team.composer.sendEmpty', 'Type a message first.')) : open;
  }

  function sendState(s) {
    if (s.staged && !s.board) return held('files', jt('team.conv.sendFiles', 'Files go to Jenny. Use Ask Jenny (Ctrl+Enter).'));
    return s.empty ? held('empty', jt('team.composer.sendEmpty', 'Type a message first.')) : open;
  }

  function decide(s) {
    const both = common(s);
    const primary = s.board || s.jenny ? 'ask' : 'send';
    return { primary, send: both || sendState(s), ask: both || askState(s) };
  }

  // Reasons the footer says in place of the rule when they hold the primary action: the model's and the uploads'. The connection has
  // its own line there; an empty draft keeps the rule (the buttons say it); staged files have the staging line.
  const FOOTER_CODES = new Set(['model', 'nogpu', 'down', 'uploads']);
  const footerReason = (d) => { const st = d[d.primary]; return !st.enabled && FOOTER_CODES.has(st.code) ? st.reason : ''; };
  // A key whose action is held says why in the box's note, unless the footer already says it (the primary's) or there is nothing to fix.
  const keyNote = (d, kind) => { const st = d[kind]; return !st.enabled && kind !== d.primary && st.code !== 'empty' && st.code !== 'busy' ? st.reason : ''; };

  return { decide, footerReason, keyNote, connectionWhy };
});
