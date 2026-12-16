/* The Team tab's start page (row 168, slice S3; owner-approved mockup team-overview, "Team tab: no team yet"): with no
 * team and no team server on this PC the Team view hosts a team or joins one. A heading and lede, then Your name and
 * This PC's name once, then two columns: Host a team (Team name, Start the team, the network sentence, Restore from a
 * file in Settings) and Join a team (Invite code, Join). The same checks, calls and sentences as Settings > Team.
 *
 * The page's state (drafts, busy keys, one sentence per place) is module state; `reset` clears it when the view is
 * hidden. The markup carries no typed text, so a store push rewrites nothing; when the markup does change (a busy
 * button, a sentence) `fill` puts the drafts back into the new fields, marks them (aria-required, aria-invalid,
 * aria-describedby) and puts the page's scroll back.
 *
 * Audit J1-J7: a press of Start or Join checks the fields it needs in page order; each wrong field carries its own
 * sentence under it, and the first one is scrolled to and focused (also when the page was not rewritten). A refusal of a
 * well-formed Join keeps its sentence by the button and focuses the invite field. "Restore a team from a file" asks
 * before it throws typed text away, then asks Settings > Team (`LANDING`) to land on its Restore button.
 *
 * With no team data on disk (E50) the store is quiet: the first Start the team or Join ends that exactly as Settings
 * does (`afterFirstAct`): the store wakes and reads once, and the shell learns there is team data. Loaded with the
 * tab's scripts (renderer-settings-script-manifest.js `teamTab`). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../shell/renderer-settings-team-strings'), require('./renderer-team-store'), require('./renderer-team-channels'), require('./renderer-team-server'));
    return;
  }
  root.rendererTeamStart = factory(root.rendererSettingsTeamStrings, root.rendererTeamStore, root.rendererTeamChannels, root.rendererTeamServer);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (words, teamStore, channels, serverPage) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const ACTIVE_HOST = new Set(['starting', 'running', 'stopping']);
  const STOPPED = new Set(['stopped', 'failed']);
  const LOST_KEY = new Set(['missing', 'set_aside']); // the host's `key` when it cannot start (as Settings' lifecycle says)
  const FIELDS = Object.freeze({ teamStartName: 'displayName', teamStartPc: 'label', teamStartTeam: 'teamName', teamStartInvite: 'invite' });
  const IDS = Object.freeze(Object.fromEntries(Object.entries(FIELDS).map(([id, key]) => [key, id]))); // each draft's field id
  const NOTE_IDS = Object.freeze({ host: 'teamStartHostNote', join: 'teamStartJoinNote' });
  const ORDER = Object.freeze({ host: ['displayName', 'label', 'teamName'], join: ['displayName', 'label', 'invite'] });
  // What an invite looks like (server/team/invites.js: `jteam<N>_` and base64url, at least 92 characters after the
  // prefix for the shortest valid one): a shorter or foreign string was cut off or is not an invite. Main still checks it.
  const INVITE_SHAPE = /^jteam[1-9]\d{0,3}_[A-Za-z0-9_-]{90,}$/u;
  const LANDING = 'jennyTeamSettingsLanding'; // read and cleared by renderer-settings-team-view.js `landOnRestore`

  function fresh() { return { drafts: { displayName: '', label: '', teamName: '', invite: '' }, busy: new Set(), errors: {}, fieldErrors: {}, leaving: false, focus: null, scroll: 0 }; }
  let page = fresh();

  function inv() { return globalThis.inventory || {}; }
  function textFieldFn() { return globalThis.inventoryTextField; }
  function okText(value, max = 40) { const text = String(value || '').trim(); return text.length >= 1 && text.length <= max; }

  // 'start' with no team and no team server here; 'wait' while nothing has been read yet (a blank view, so a team
  // that is about to arrive never flashes another state); '' otherwise.
  function phase(data) {
    const host = data.host;
    if (data.teams.length || (host && (host.deployed === true || ACTIVE_HOST.has(host.state)))) return '';
    return host || (data.hostRead && data.hostRead.seq > 0) ? 'start' : 'wait';
  }

  // ---------------------------------------------------------------- markup

  // A refusal from main for a well-formed press, by its button.
  function note(place) {
    const text = page.errors[place];
    return text ? '<p class="team-start__note team-set-note" role="status" id="' + NOTE_IDS[place] + '" data-team-start-note="' + place + '">' + escapeHtml(text) + '</p>' : '';
  }

  // One field with its "Required" mark and help line, and the sentence of a wrong value directly under it.
  function cell(key, label, help, { maxLength = 40, placeholder = '' } = {}) {
    const id = IDS[key];
    const problem = page.fieldErrors[key];
    return '<div class="team-start__cell">' + textFieldFn()({ id, label, value: '', maxLength, placeholder, className: 'team-start__field' })
      + '<p class="team-start__hint" id="' + id + 'Hint"><span class="team-start__req">' + escapeHtml(jt('team.start.required', 'Required')) + '</span>' + (help ? ' ' + escapeHtml(help) : '') + '</p>'
      + (problem ? '<p class="team-start__error team-set-note" id="' + id + 'Error" data-team-start-error="' + key + '">' + escapeHtml(problem) + '</p>' : '') + '</div>';
  }

  // The sentence for a field's wrong value, or '' when it is fine.
  function problem(key) {
    const value = String(page.drafts[key] || '').trim();
    if (key === 'invite') {
      if (!value) return jt('team.start.error.inviteEmpty', 'Paste the invite code you were sent.');
      return value.length <= 512 && INVITE_SHAPE.test(value) ? '' : jt('team.start.error.inviteShort', 'That code looks incomplete. Check the whole code was pasted.');
    }
    if (okText(value)) return '';
    if (key === 'displayName') return jt('team.start.error.displayName', 'Your name: use 1 to 40 characters with no hidden characters.');
    if (key === 'label') return jt('team.start.error.label', 'This PC’s name: use 1 to 40 characters with no hidden characters.');
    return jt('team.start.error.teamName', 'Team name: use 1 to 40 characters with no hidden characters.');
  }

  function go(action, label, busyKey, held) {
    return inv().actionButton({ label, variant: 'primary', size: 'sm', dataset: { 'team-tab-action': action },
      disabled: held || page.busy.has(busyKey), ...(held ? { title: words.forceLocalText() } : {}) });
  }

  // Typed text is not in the markup, so a rewrite would take the page back to the top: its place is read just before.
  function readScroll() {
    const view = globalThis.document && typeof globalThis.document.querySelector === 'function' ? globalThis.document.querySelector('.team-start') : null;
    page.scroll = view ? view.scrollTop : 0;
  }

  // A link to a part of Settings > Team ("Restore a team from a file…", or "Use a picture of an invite…" by the invite field)
  // and, when following it would lose typed text, the question beside it. `part`: the Settings landing (`LINKS`).
  const LINKS = Object.freeze({ restore: 'teamStartRestore', 'join-picture': 'teamStartPicture' });
  function restoreHtml(part = 'restore') {
    const label = part === 'restore' ? jt('team.start.restore', 'Restore a team from a file…') : jt('team.start.picture', 'Use a picture of an invite…');
    const link = inv().actionButton({ plain: true, className: 'team-start__link', domId: LINKS[part], label,
      dataset: { 'team-tab-action': 'open-settings', 'team-start-restore': part } });
    if (page.leaving !== part) return link;
    return link + '<div class="team-start__leave" role="group" aria-labelledby="teamStartLeaveText" data-team-start-leave-ask>'
      + '<p id="teamStartLeaveText">' + escapeHtml(jt('team.start.leave.ask', 'Leave setup? What you typed here is cleared.')) + '</p><div class="team-start__go">'
      + inv().actionButton({ label: jt('team.start.leave.leave', 'Leave'), size: 'sm', dataset: { 'team-tab-action': 'open-settings', 'team-start-leave': part } })
      + inv().actionButton({ label: jt('team.start.leave.stay', 'Stay'), variant: 'primary', size: 'sm', domId: 'teamStartStay', dataset: { 'team-tab-action': 'start-stay' } }) + '</div></div>';
  }

  function html(store, which) {
    readScroll();
    if (which === 'wait') return '<div class="team-shell" data-team-state="loading" data-column="none"><div class="team-main"></div></div>';
    const held = store.forceLocal();
    return '<div class="team-shell" data-team-state="none" data-column="none"><div class="team-main"><div class="team-start">'
      + '<h2>' + escapeHtml(jt('team.start.heading', 'Work with people you trust')) + '</h2>'
      + '<p class="team-start__lede">' + escapeHtml(jt('team.start.lede', 'Host a team on this PC or join someone else’s. Your own chats stay on this PC either way.')) + '</p>'
      + (held ? '<p class="team-start__held" role="status">' + escapeHtml(words.forceLocalText()) + '</p>' : '')
      + '<p class="team-start__jump">' + escapeHtml(jt('team.start.jump', 'Have an invite?')) + ' '
      + inv().actionButton({ plain: true, className: 'team-start__link', label: jt('team.start.jumpLink', 'Go to Join'), dataset: { 'team-tab-action': 'start-go-join' } }) + '</p>'
      + '<div class="team-start__you" role="group" aria-label="' + escapeHtml(jt('settings.team.you.heading', 'You')) + '">'
      + cell('displayName', jt('settings.team.you.name', 'Your name'), jt('settings.team.you.nameHelp', '1 to 40 characters.'))
      + cell('label', jt('settings.team.you.pc', 'This PC’s name'), jt('settings.team.you.pcHelp', 'Helps you tell your devices apart.'))
      + '<p class="team-start__fine">' + escapeHtml(jt('settings.team.you.copy', 'How you appear to the people in a team.')) + '</p></div>'
      + '<div class="team-start__cols"><section class="team-start__col" aria-labelledby="teamStartHostHeading">'
      + '<h3 id="teamStartHostHeading">' + escapeHtml(jt('settings.team.host.heading', 'Host a team')) + '</h3>'
      + '<p>' + escapeHtml(jt('settings.team.host.copy', 'This PC becomes the team’s server. Up to eight people, you included. It runs while Jenny is open.')) + '</p>'
      + cell('teamName', jt('settings.team.host.name', 'Team name'), jt('settings.team.host.nameHelp', 'Members see this name.'))
      + '<div class="team-start__go">' + go('start-host', jt('team.start.host', 'Start the team'), 'host', held) + '</div>' + note('host')
      + '<p class="team-start__fine">' + escapeHtml(jt('settings.team.host.serverHelp', 'Windows may ask once to allow Jenny on your network. People on the same network can then join with an invite.')) + '</p>'
      + restoreHtml()
      + '</section><section class="team-start__col" aria-labelledby="teamStartJoinHeading">'
      + '<h3 id="teamStartJoinHeading">' + escapeHtml(jt('settings.team.join.heading', 'Join a team')) + '</h3>'
      + '<p>' + escapeHtml(jt('team.start.join.copy', 'Paste the invite code someone sent you. The team owner reviews your request.')) + '</p>'
      + cell('invite', jt('settings.team.join.code', 'Invite code'), '', { maxLength: 512, placeholder: jt('settings.team.join.placeholder', 'jteam2_…') })
      + '<div class="team-start__go">' + go('start-join', jt('settings.team.join.join', 'Join'), 'join', held) + '</div>' + note('join')
      + restoreHtml('join-picture')
      + '</section></div></div></div></div>';
  }

  // The fields' marks: required, wrong (with the sentence under it), and what describes each.
  function decorate(root) {
    for (const [key, id] of Object.entries(IDS)) {
      const input = root.querySelector('#' + id);
      if (!input) continue;
      input.setAttribute('aria-required', 'true');
      if (root.querySelector('#' + id + 'Error')) input.setAttribute('aria-invalid', 'true'); else input.removeAttribute('aria-invalid');
      const refs = [id + 'Hint', id + 'Error', key === 'invite' ? NOTE_IDS.join : key === 'teamName' ? NOTE_IDS.host : ''].filter((ref) => ref && root.querySelector('#' + ref));
      input.setAttribute('aria-describedby', refs.join(' '));
    }
  }

  // After a rewrite: the drafts back into the new fields, the marks, the page's place, and the stopped server's page reads
  // its facts (`render` redraws the view).
  function fill(root, render) {
    serverPage.tab.fill(root, render);
    for (const [id, key] of Object.entries(FIELDS)) {
      const input = root.querySelector('#' + id);
      if (input && input.value !== page.drafts[key]) input.value = page.drafts[key];
    }
    decorate(root);
    const view = root.querySelector('.team-start');
    if (view && page.scroll > 0) view.scrollTop = page.scroll;
  }

  // A wrong field's sentence goes as soon as its value is right (in place: a redraw would cost the field its caret).
  function onInput(event) {
    const input = event.target;
    const key = FIELDS[input && input.id];
    if (!key) return;
    page.drafts[key] = String(input.value || '');
    if (!page.fieldErrors[key] || problem(key)) return;
    page.fieldErrors[key] = '';
    const root = typeof input.closest === 'function' ? input.closest('.team-start') : null;
    if (!root) return;
    const sentence = root.querySelector('#' + IDS[key] + 'Error');
    if (sentence) sentence.remove();
    decorate(root);
  }

  // Moves the keyboard to what the last press asked for: the first wrong field (scrolled to the middle), the invite field
  // with its refusal in view, or a control of the page. Runs after the redraw, which restores its own idea of focus first.
  function settle(ctx) {
    const want = page.focus;
    page.focus = null;
    const doc = (ctx && ctx.target && ctx.target.ownerDocument) || globalThis.document;
    const root = doc && typeof doc.querySelector === 'function' ? doc.querySelector('.team-start') : null;
    const el = want && root ? root.querySelector('#' + want.id) : null;
    if (!el) return;
    if (want.scroll) {
      const shown = (want.note && root.querySelector('[data-team-start-note="' + want.note + '"]')) || el;
      if (typeof shown.scrollIntoView === 'function') shown.scrollIntoView({ block: 'center' });
    }
    el.focus({ preventScroll: want.scroll === true });
  }

  // --------------------------------------------------------------- actions

  // One call per button at a time. A failure says its sentence under its column; a success clears its field and
  // re-reads all. The button comes back even when a step throws.
  async function send(key, method, payload, ctx, after) {
    const s = page;
    s.busy.add(key);
    try {
      ctx.render();
      const answer = await ctx.store.call(method, payload);
      teamStore.afterFirstAct(ctx.store, answer); // E50: the first answered act ends the quiet start
      if (answer.ok && answer.host) ctx.store.seed({ host: answer.host });
      if (s !== page) return;
      if (!answer.ok) { s.errors[key] = words.errorText(answer.error || teamStore.NO_ANSWER); s.focus = { id: key === 'join' ? IDS.invite : IDS.teamName, note: key, scroll: true }; return; }
      after();
      await ctx.store.refreshAll();
    } finally { s.busy.delete(key); if (s === page) { ctx.render(); settle(ctx); } }
  }

  // Restore (and the Leave beside it) go to Settings by the tab's own `open-settings`: this answers false for them, after
  // asking first when typed text would be lost, and leaves a request for Settings to land on its Restore button.
  function restoreClick(ctx) {
    const data = (ctx.target && ctx.target.dataset) || {};
    const leave = data.teamStartLeave !== undefined;
    if (!leave && data.teamStartRestore === undefined) return false;
    const asked = leave ? data.teamStartLeave : data.teamStartRestore;
    const part = Object.prototype.hasOwnProperty.call(LINKS, asked) ? asked : 'restore';
    if (!leave && Object.values(page.drafts).some((text) => text.trim())) {
      page.leaving = part;
      page.focus = { id: 'teamStartStay' };
      ctx.render();
      settle(ctx);
      return true;
    }
    if (leave) { page.drafts = fresh().drafts; page.fieldErrors = {}; page.errors = {}; page.leaving = false; ctx.render(); }
    globalThis[LANDING] = { part, at: Date.now() };
    return false;
  }

  // `ctx`: { store, render, target }. True when the action was the start page's or the stopped server page's.
  function action(name, ctx) {
    if (serverPage.tab.action(name, ctx)) return true;
    if (name === 'open-settings') return restoreClick(ctx);
    if (name === 'start-stay' || name === 'start-go-join') {
      const stay = name === 'start-stay';
      const back = LINKS[page.leaving] || LINKS.restore; // Stay: back to the link that asked
      if (stay) { page.leaving = false; ctx.render(); }
      page.focus = { id: stay ? back : IDS.invite, scroll: !stay };
      settle(ctx);
      return true;
    }
    if (name !== 'start-host' && name !== 'start-join') return false;
    const key = name === 'start-host' ? 'host' : 'join';
    if (page.busy.has(key) || ctx.store.forceLocal()) return true;
    const draft = page.drafts;
    page.errors[key] = '';
    let first = '';
    for (const field of ORDER[key]) { page.fieldErrors[field] = problem(field); if (!first && page.fieldErrors[field]) first = field; }
    if (first) { page.focus = { id: IDS[first], scroll: true }; ctx.render(); settle(ctx); return true; }
    const who = { display_name: draft.displayName.trim(), label: draft.label.trim() };
    if (key === 'host') void send('host', 'hostDeploy', { name: draft.teamName.trim(), ...who }, ctx, () => { draft.teamName = ''; const hosted = ctx.store.snapshot().host; if (hosted && hosted.team_id) channels.select(hosted.team_id, channels.OVERVIEW); });
    else void send('join', 'join', { invite: draft.invite.trim(), ...who }, ctx, () => { draft.invite = ''; });
    return true;
  }

  // The Start of a stopped server in the Team view's "not running" state (renderer-team-tab-view.js): the hostDeploy
  // payload, or null when it cannot be offered (no saved team name, a lost key, a platform that cannot host, a server
  // that is not stopped, or names this PC does not know: the hosted team's row saved with the membership).
  function restart(store) {
    const { host, teams } = store.snapshot();
    if (!host || host.deployed !== true || !okText(host.team_name) || !STOPPED.has(host.state)) return null;
    if (LOST_KEY.has(host.key) || host.reason === 'team_host_platform_unavailable') return null;
    const row = teams.find((team) => team.team_id === host.team_id);
    return row && okText(row.display_name) && okText(row.label) ? { name: host.team_name, display_name: row.display_name, label: row.label } : null;
  }

  function reset() { page = fresh(); serverPage.tab.reset(); }

  return { phase, html, fill, onInput, action, restart, reset, send };
});
