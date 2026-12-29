/* Team tab markup (row 123, slice 1g-2; the chat frame since slice 2a-5a, owner-
 * approved mockup team-chat-2a5). Pure: a view model in,
 * HTML strings out, built from inventory primitives.
 *
 * A connected team is a channel: the frame (`frameHtml`) holds the left column
 * (switcher and connection, "Wants to join" for people set aside, Channels,
 * People), and the main area's regions: the channel header, the
 * banner line, the join notice, the timeline and the composer. The controller
 * (renderer-team-tab.js) writes the frame once per shown channel and then
 * patches the column's head and lists, the header and the banner from
 * `panelHeadHtml`, `panelHtml`, `headHtml` and `bannerHtml`; the column's
 * search region, the notice and the timeline have their own modules.
 * A team behind a gate, or no team, is one whole-view state (`shellHtml`).
 * Design law: no side bars, no cards, state never by colour alone.
 *
 * Direct messages (slice 2d renderer, owner picks 2026-11-12, mockup team-dm): the column's
 * "Direct messages" label (with a New message plus for a member who may start one) and one row per conversation
 * between Channels and Projects; a direct conversation's header (the other people's names, a presence dot for one
 * person, the standing line "The team's host can read direct messages." in the sub line's place); the New message
 * view's header and its region in place of the timeline and composer.
 *
 * Shared projects (slice 3-10, owner picks picks_3-10.md): the column's "Projects" section between Direct messages
 * and GPUs (renderer-team-project-column.js), and a project page or shared conversation as a frame of its own (the
 * pseudo ids `proj:` and `conv:`), whose one region (`data-team-region="project"`) the page draws with its header.
 *
 * The Overview (row 168, renderer-team-overview.js): one row above Channels (the pseudo id `channels.OVERVIEW`), its
 * header, and its region (`data-team-region="overview"`) that the page draws and patches itself.
 *
 * Channels (row 173, renderer-team-channel-menu.js and -form.js): a plus on the Channels label (the control Direct messages
 * has, greyed with its reason for a read-only member), #team then the live custom channels, then a folded "Archived · N"
 * group. The header's sub line leads with the topic (an archived channel's with who archived it and when), an options button
 * follows the bell, and a rename or topic edit takes the name or the sub line's place. The New channel view shares the
 * picker's region. `vm.channelUi` is the controller's part of the view model: the open edit, the menu, the fold. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../shell/renderer-settings-team-strings'), require('../shell/renderer-settings-team-view'),
      require('../shell/renderer-settings-team-owner-view'), require('./renderer-team-chat-store'), require('./renderer-team-channels'), require('./renderer-team-gpus'),
      require('./renderer-team-pins'), require('./renderer-team-project-column'), require('./renderer-team-server'), require('./renderer-team-channel-menu'), require('./renderer-team-list-rail'), require('./renderer-team-project-at-work'));
    return;
  }
  root.rendererTeamTabView = factory(root.rendererSettingsTeamStrings, root.rendererSettingsTeamView, root.rendererSettingsTeamOwnerView,
    root.rendererTeamChatStore, root.rendererTeamChannels, root.rendererTeamGpus, root.rendererTeamPins, root.rendererTeamProjectColumn, root.rendererTeamServer, root.rendererTeamChannelMenu, root.rendererTeamListRail, root.rendererTeamProjectAtWork);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (words, settingsView, ownerView, chatStore, channels, gpus, pins, projectColumn, serverPage, channelMenu, rail, atWork) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, Object.assign({ count }, params || {})); };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  // The status row's tone for each connection state; any other state has the plain dot.
  const TONES = { online: 'success', connecting: 'warning', reconnecting: 'warning', offline: 'danger' };
  const PANEL_ID = 'teamTabPanel';
  const SVG = (paths) => '<svg viewBox="0 0 16 16" aria-hidden="true">' + paths + '</svg>';
  const { FOLD, PICK } = projectColumn;
  const BACK = SVG('<path d="M9.5 3.5L5 8l4.5 4.5"/>');
  const SEARCH = SVG('<circle cx="7" cy="7" r="4"/><path d="M10 10l3.5 3.5"/>');
  const BELL = SVG('<path d="M4 11V7.5a4 4 0 0 1 8 0V11l1 1.5H3zM6.5 14h3"/>');
  const BELL_OFF = SVG('<path d="M4 11V7.5a4 4 0 0 1 8 0V11l1 1.5H3zM2.5 2.5l11 11"/>');
  const PLUS = SVG('<path d="M8 3.5v9M3.5 8h9"/>');
  const CLOSE = SVG('<path d="M4 4l8 8M12 4l-8 8"/>');
  const OVERVIEW_GLYPH = SVG('<rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1"/><rect x="9" y="2.5" width="4.5" height="4.5" rx="1"/><rect x="2.5" y="9" width="4.5" height="4.5" rx="1"/><rect x="9" y="9" width="4.5" height="4.5" rx="1"/>');
  const MUTED = '<svg class="team-row__muted" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M4 11V7.5a4 4 0 0 1 8 0V11l1 1.5H3zM2.5 2.5l11 11"/></svg>';

  function inv() { return globalThis.inventory || {}; }
  // Row 223 Phase 4: the header's Catch me up (renderer-team-catch-up.js, resolved when used: it loads before the tab view).
  function catchUpButton(vm) {
    const module_ = globalThis.rendererTeamCatchUp || (typeof require === 'function' ? require('./renderer-team-catch-up') : null);
    return module_ ? module_.channelButton(vm) : '';
  }
  const withAttrs = channels.withAttrs;

  function notifyText(level) {
    if (level === 'mentions') return jt('team.chat.notify.mentions', 'Mentions only');
    if (level === 'none') return jt('team.chat.notify.none', 'Nothing');
    return jt('team.chat.notify.all', 'All messages');
  }

  // The one quiet fact beside a team in the switcher: the connection in words unless it is connected.
  function teamFact(team, hostedHere) {
    if (team.state !== 'online') return words.connectionText(team.state);
    const role = words.roleText(team.role);
    return hostedHere ? jt('team.tab.hostedHere', '{role} · hosted here', { role }) : role;
  }

  const collators = new Map();
  function collator() {
    const tag = globalThis.jennyI18n?.tag?.() || undefined;
    if (!collators.has(tag)) collators.set(tag, new Intl.Collator(tag, { sensitivity: 'base', numeric: true }));
    return collators.get(tag);
  }
  // The owner first, then names in the locale's order.
  function sortPeople(members) {
    const order = collator();
    return members.slice().sort((a, b) => (b.role === 'owner') - (a.role === 'owner')
      || order.compare(String(a.display_name || ''), String(b.display_name || '')));
  }

  function tabButton(action, label, { variant = 'secondary', teamId = '', disabled = false, ...more } = {}) {
    const dataset = { 'team-tab-action': action };
    if (teamId) dataset['team-id'] = teamId;
    return inv().actionButton({ label, variant, size: 'sm', dataset, disabled, ...more });
  }

  function label(text, count) {
    return '<h3 class="team-panel__label"><span>' + escapeHtml(text) + '</span>'
      + (count === null ? '' : '<span>' + escapeHtml(String(count)) + '</span>') + '</h3>';
  }

  // ------------------------------------------------------------ left column

  // Row 218 (finding 9): this PC's own server, stopped, has no name from a connection; its saved name stands in.
  function namedTeam(team, host) {
    if (!team || team.team_name || !host || host.team_id !== team.team_id || !host.team_name) return team;
    return Object.assign({}, team, { team_name: host.team_name });
  }

  // `framed`: the head of the team's frame, which ends with "Hide the list" (a gate's head has no list to hide). A connected
  // team's state goes into the switch button's words; in any other state the status row stays, so a problem is never in a tooltip.
  function panelHead(vm, framed = false) {
    const name = words.teamName(namedTeam(vm.team, vm.host));
    const online = vm.team.state === 'online';
    const state = words.connectionText(vm.team.state);
    return '<div class="team-panel__head">' + inv().actionButton({
      plain: true, className: 'team-switch', domId: 'teamTabSwitch', title: online ? jt('team.tab.switchState', 'Switch team · {state}', { state }) : jt('team.tab.switch', 'Switch team'),
      ariaLabel: online ? jt('team.tab.switchLabelState', '{team}, {state}, switch team', { team: name, state }) : jt('team.tab.switchLabel', '{team}, switch team', { team: name }),
      ariaHaspopup: 'menu', ariaExpanded: vm.menuOpen === true,
      dataset: { 'team-tab-action': 'switch' }, trustedHtml: '<span class="team-panel__title">' + escapeHtml(name) + '</span>' + PICK,
    }) + (online ? '' : inv().statusRow({ tone: TONES[vm.team.state], message: state, compact: true, className: 'team-panel__host' }))
      + (framed ? rail.hideHtml() : '') + '</div>';
  }

  // People set aside from the join notice (Later), with their own Admit and Decline.
  function wantsHtml(vm) {
    if (!vm.canAdmit || !vm.aside.length) return '';
    return '<div class="team-wants" data-team-wants>' + label(jt('team.tab.wantsToJoin', 'Wants to join'), vm.aside.length)
      + '<ul class="team-set-list">' + vm.aside.map((member) => ownerView.pendingRow(vm, member)).join('') + '</ul>'
      + settingsView.note(vm.errors.wants) + '</div>';
  }

  // `title`: '#name', or a direct conversation's names.
  function channelLabel(channel, title) {
    const params = { channel: title };
    let text = params.channel;
    if (channel.unread_capped && channel.mention) text = jt('team.chat.row.cappedMention', '{channel}, more than 99 unread, mentions you', params);
    else if (channel.unread_capped) text = jt('team.chat.row.capped', '{channel}, more than 99 unread', params);
    else if (channel.unread > 0 && channel.mention) text = jtn('team.chat.row.unreadMention', channel.unread, params, '{channel}, {count} unread, mentions you', '{channel}, {count} unread, mentions you');
    else if (channel.unread > 0) text = jtn('team.chat.row.unread', channel.unread, params, '{channel}, {count} unread', '{channel}, {count} unread');
    else if (channel.mention) text = jt('team.chat.row.mention', '{channel}, mentions you', params);
    return channel.notify === 'none' ? jt('team.chat.row.muted', '{label}, notifications off', { label: text }) : text;
  }

  // A channel row, or (`lead`, `name` and `title` given) a direct conversation's row with its presence dot or people count.
  // `meta` (text): a "Jump to" row for search: the word after the name, no unread pill or muted glyph, never the current row.
  function channelRow(vm, channel, { lead = '<span class="team-row__glyph" aria-hidden="true">#</span>', name = vm.channelName(channel.channel_id), title = '#' + name, className = '', meta = '' } = {}) {
    const unread = !meta && (channel.unread > 0 || channel.unread_capped === true);
    const count = unread ? '<span class="team-count"' + (channel.mention ? ' data-mention="true"' : '') + ' aria-hidden="true">'
      + (channel.unread_capped ? '99+' : escapeHtml(String(channel.unread))) + '</span>' : '';
    const label = meta ? title : channelLabel(channel, title);
    const button = inv().actionButton({
      plain: true, className: 'team-row team-row--link' + className, ariaLabel: label, title: label,
      dataset: { 'team-channel': channel.channel_id, unread: unread ? 'true' : 'false' },
      trustedHtml: lead + '<span class="team-row__name" dir="auto">' + escapeHtml(name) + '</span>' + (meta ? '<span class="team-row__meta" dir="auto">' + escapeHtml(meta) + '</span>' : (channel.notify === 'none' ? MUTED : '') + count),
    });
    return withAttrs(button, { 'aria-current': !meta && channel.channel_id === vm.channelId ? 'true' : 'false' });
  }

  // The unread messages a folded heading shows: the sum over its rows, a capped row counting 100 ("more than 99").
  function rolledUp(rows) {
    return { unread: rows.reduce((sum, row) => sum + projectColumn.unreadOf(row), 0), mention: rows.some((row) => row.mention) };
  }

  // The direct conversation with exactly this one other person, or undefined.
  function directWith(vm, memberId) {
    return (vm.directs || []).find((channel) => { const ids = channels.others(channel, vm.team.member_id); return ids.length === 1 && ids[0] === memberId; });
  }

  // The presence dot of a two-person conversation's other person (its fact as the tooltip), else ''. `named`: the
  // header's dot, which also carries the fact as its accessible name; a row's dot is hidden (the row says it).
  function personDot(vm, ids, named = false) {
    if (ids.length !== 1) return '';
    const member = (vm.presence || []).find((m) => m.member_id === ids[0]) || null;
    const lost = vm.team.state !== 'online';
    const presence = lost ? 'unknown' : member && live(member) ? member.state : 'offline';
    const fact = escapeHtml(lost ? jt('team.people.statusUnknown', 'status unknown') : channels.presenceText(member, vm.lastSeen));
    return '<span class="team-dot" data-p="' + presence + '" title="' + fact + '"' + (named ? ' role="img" aria-label="' + fact + '"' : ' aria-hidden="true"') + '></span>';
  }

  // "Direct messages" with its plus (a member who may start one), then one row per conversation; '' when there is
  // neither a conversation nor a way to start one. Several people show their number (this member included).
  function directsHtml(vm) {
    if (!vm.directs.length && !vm.mayStart) return '';
    const add = jt('team.dm.heading', 'New message');
    const plus = vm.mayStart ? inv().actionButton({ plain: true, className: 'team-icon-btn', ariaLabel: add, title: add, dataset: { 'team-tab-action': 'dm-new' }, trustedHtml: PLUS }) : '';
    const folded = vm.listFolds.directs;
    const rows = folded ? '' : vm.directs.map((channel) => {
      const ids = channels.others(channel, vm.team.member_id);
      const lead = personDot(vm, ids) || '<span class="team-row__glyph" aria-hidden="true">' + escapeHtml(String(ids.length + 1)) + '</span>';
      const name = vm.titleOf(channel.channel_id);
      return channelRow(vm, channel, { lead, name, title: name, className: ' team-dm-row' });
    }).join('') || '<p class="team-col-empty">' + escapeHtml(jt('team.dm.none', 'No direct messages yet.')) + '</p>';
    return '<div class="team-directs" data-team-directs' + (folded ? ' data-folded="true"' : '') + '>'
      + projectColumn.sectionHead({ key: 'directs', text: jt('team.dm.label', 'Direct messages'), folded, ...rolledUp(vm.directs), add: plus }) + rows + '</div>';
  }

  // "Channels" with its plus, #team and the live channels, then the folded group of archived ones (muted rows, a fold button
  // that says how many; open or folded as the controller holds it for this team).
  function channelsHtml(vm) {
    const blocked = channelMenu.createWhy(vm.team);
    const add = jt('team.channels.new', 'New channel');
    const plus = inv().actionButton({ plain: true, className: 'team-icon-btn', ariaLabel: blocked || add, title: blocked || add, disabled: Boolean(blocked),
      dataset: { 'team-tab-action': 'channel-new' }, trustedHtml: PLUS });
    const gone = vm.archived || [];
    const open = Boolean(vm.channelUi && vm.channelUi.foldOpen);
    const fold = gone.length ? inv().actionButton({ plain: true, className: 'team-arch-fold', ariaExpanded: open, title: jt('team.channels.archivedTitle', 'Show or hide archived channels'), dataset: { 'team-tab-action': 'archived-fold' },
      trustedHtml: FOLD + '<span>' + escapeHtml(jt('team.channels.archivedFold', 'Archived · {count}', { count: gone.length })) + '</span>' })
      + (open ? gone.map((channel) => channelRow(vm, channel, { className: ' team-row--archived',
        title: jt('team.channels.row.archived', '{channel}, archived', { channel: '#' + vm.channelName(channel.channel_id) }) })).join('') : '') : '';
    const folded = vm.listFolds.channels;
    return '<div class="team-channels"' + (folded ? ' data-folded="true"' : '') + '>' + overviewRow(vm) + ticketsMine().rowHtml(vm)
      + projectColumn.sectionHead({ key: 'channels', text: jt('team.chat.channels', 'Channels'), folded, ...rolledUp(vm.channels), add: plus })
      + (folded ? '' : vm.channels.map((channel) => channelRow(vm, channel)).join('') + fold) + '</div>';
  }

  function personName(vm, member) {
    return member.member_id === vm.team.member_id ? jt('settings.team.people.you', '{name} (you)', { name: chatStore.isolate(member.display_name) }) : member.display_name;
  }

  const live = (member) => member.state === 'online' || member.state === 'away';
  // The dot's state (audit N3): the three the host sends; anything else, or no presence read yet, is not known.
  const stateOf = (member) => (member.state === 'online' || member.state === 'away' || member.state === 'offline' ? member.state : 'unknown');

  // What the host last said of people counts only while the team is connected: otherwise nothing claims presence.
  const presenceKnown = (vm) => Boolean(vm.presence) && vm.team.state === 'online';

  // A person's state in words for assistive technology, after the name ("Dot, online"). Away is said by the visible fact already.
  function stateWords(vm, member, known) {
    if (!known) return jt('team.people.statusUnknown', 'status unknown');
    return stateOf(member) === 'unknown' ? jt('team.people.statusUnknown', 'status unknown') : channels.presenceText(member, vm.lastSeen);
  }
  const stateText = (vm, member, known) => (known && member.state === 'away' ? '' : '<span class="sr-only">, ' + escapeHtml(stateWords(vm, member, known)) + '</span>');

  // The mini-avatar with presence pip (D4 A, falling back to plain dot if avatars helper absent), the name and the one quiet fact.
  function avatarsApi() { return globalThis.rendererTeamAvatars || (typeof require === 'function' ? require('./renderer-team-avatars') : null); }
  function personInner(vm, member, known, withState = false) {
    let fact = member.role === 'member' ? '' : words.roleText(member.role);
    if (known && member.state === 'away') fact = jt('team.chat.presence.away', 'away');
    else if (known && member.state === 'offline' && member.last_seen_at) fact = vm.lastSeen(member.last_seen_at) || fact;
    const av = avatarsApi();
    const pip = vm.team.state !== 'online' ? 'unknown' : known ? stateOf(member) : '';
    const lead = av && typeof av.miniAvatarHtml === 'function'
      ? av.miniAvatarHtml(member, { presence: pip })
      : (pip ? '<span class="team-dot" data-p="' + pip + '" aria-hidden="true"></span>' : '');
    return lead + '<span class="team-row__name" dir="auto">' + escapeHtml(personName(vm, member)) + '</span><span class="team-row__meta">' + escapeHtml(fact) + '</span>' + (withState ? stateText(vm, member, known) : '');
  }

  // A person's plain row (the Overview's, and this member's own); offline names are muted by `data-off`.
  function personRow(vm, member, known, extraHtml = '') {
    return '<li class="team-row team-row--member"' + (known && !live(member) ? ' data-off="true"' : '') + '>' + personInner(vm, member, known, true) + extraHtml + '</li>';
  }

  // The column's row for someone else: a button that opens the conversation with them. A member who may not start one
  // gets it greyed with the reason when there is none yet. Its name also says the presence, so offline is never colour alone.
  function personButton(vm, member, known) {
    const blocked = !vm.mayStart && !directWith(vm, member.member_id);
    const message = jt('team.people.message', 'Message {name}', { name: member.display_name });
    const why = jt('team.people.messageBlocked', 'Read-only members cannot start a direct message.');
    // The name says the presence, and the reason when the row is greyed (a tooltip alone is not read out).
    const named = blocked ? projectColumn.withFacts(message, why) : projectColumn.withFacts(message, stateWords(vm, member, known));
    return inv().actionButton({
      plain: true, className: 'team-row team-row--link team-row--member', ariaLabel: named, disabled: blocked,
      title: blocked ? why : message,
      dataset: { 'team-tab-action': 'person-message', 'member-id': member.member_id }, trustedHtml: personInner(vm, member, known),
    });
  }
  function personLink(vm, member, known) {
    if (member.member_id === vm.team.member_id) return personRow(vm, member, known);
    return '<li' + (known && !live(member) ? ' data-off="true"' : '') + '>' + personButton(vm, member, known) + '</li>';
  }

  // The people to draw: online (and away) first, then offline, each in `sortPeople`'s order; one plain sorted list while
  // presence is not read or the team is not connected.
  function peopleOf(vm) {
    if (presenceKnown(vm)) return sortPeople(vm.presence.filter(live)).concat(sortPeople(vm.presence.filter((member) => !live(member))));
    const list = vm.presence || vm.people;
    return list ? sortPeople(list) : null;
  }

  // One People list under one heading ("N online", or how many there are before presence is read), foldable.
  function peopleHtml(vm) {
    const note = settingsView.note(vm.rosterError ? words.errorText(vm.rosterError) : '');
    const people = peopleOf(vm);
    const known = presenceKnown(vm);
    const online = known ? people.filter(live).length : 0;
    const fact = known ? jt('team.people.online', '{count} online', { count: online }) : people ? String(people.length) : '';
    const folded = vm.listFolds.people;
    return '<div class="team-people" data-team-people' + (folded ? ' data-folded="true"' : '') + '>'
      + projectColumn.sectionHead({ key: 'people', text: jt('settings.team.people.heading', 'People'), folded, fact })
      + (folded ? '' : '<ul class="team-list" data-team-people-list>' + (people || []).map((member) => personLink(vm, member, known)).join('') + '</ul>') + note + '</div>';
  }

  // "Jump to" in the search (row 221 D4 A; row 259 C8): the names this list holds, each with the list's own row for it: the
  // channels, direct conversations, projects with their channels and conversations, then other people without a 1:1 DM.
  function jumpNames(vm) {
    const row = (channel, options) => channelRow(vm, channel, options);
    const known = presenceKnown(vm);
    const where = jt('team.search.whereChannel', 'Channel');
    const dmWhere = jt('team.search.whereDm', 'Direct message');
    const directRows = (vm.directs || []).map((channel) => {
      const ids = channels.others(channel, vm.team.member_id);
      const lead = personDot(vm, ids) || '<span class="team-row__glyph" aria-hidden="true">' + escapeHtml(String(ids.length + 1)) + '</span>';
      const name = vm.titleOf(channel.channel_id);
      return { name, html: () => row(channel, { lead, name, title: projectColumn.withFacts(name, dmWhere), className: ' team-dm-row', meta: dmWhere }) };
    });
    return [
      ...vm.channels.map((channel) => {
        const name = '#' + vm.channelName(channel.channel_id);
        return { name, html: () => row(channel, { meta: where, title: projectColumn.withFacts(name, where) }) };
      }),
      ...directRows,
      ...projectColumn.jumpEntries(vm.projects, { channelRow: row }),
      ...(peopleOf(vm) || []).filter((member) => member.member_id !== vm.team.member_id && !directWith(vm, member.member_id))
        .map((member) => ({ name: String(member.display_name || ''), html: () => personButton(vm, member, known) })),
    ];
  }

  // The column's lists, below its head and search region (search replaces them while it holds text).
  // Slice 4e: the team's GPUs (renderer-team-gpus.js) sit before the people, and both under one thin line (row 221).
  function panelHtml(vm) {
    return wantsHtml(vm) + channelsHtml(vm) + directsHtml(vm)
      + projectColumn.sectionHtml(vm.projects, { channelRow: (channel, options) => channelRow(vm, channel, options), folded: vm.listFolds.projects })
      + '<div class="team-aside">' + atWork.sectionHtml(vm.projects, { folded: vm.listFolds.at_work }) + gpus.sectionHtml(vm.gpus, { sectionHead: projectColumn.sectionHead, folded: vm.listFolds.gpus }) + peopleHtml(vm) + '</div>';
  }

  // ------------------------------------------------------------ the Overview

  // Row 272: the My tickets row under Overview (renderer-team-tickets-mine.js, resolved when used).
  const ticketsMine = () => globalThis.rendererTeamTicketsMine || (typeof require === 'function' ? require('./renderer-team-tickets-mine') : null);

  // The row above Channels' label, in its block: a page, not a channel, so it has its own action and no unread state. The
  // count is the people waiting to join, for the owner who lets them in.
  function overviewRow(vm) {
    const title = jt('team.ov.title', 'Overview');
    const waiting = vm.waitingCount || 0;
    const label = waiting ? jt('team.ov.rowWaiting', 'Overview, {count} waiting to join', { count: waiting }) : title;
    const button = inv().actionButton({
      plain: true, className: 'team-row team-row--link team-ov-row', ariaLabel: label, title: label, dataset: { 'team-tab-action': 'overview' },
      trustedHtml: '<span class="team-row__glyph" aria-hidden="true">' + OVERVIEW_GLYPH + '</span><span class="team-row__name">' + escapeHtml(title) + '</span>'
        + (waiting ? '<span class="team-count" data-mention="true" aria-hidden="true">' + escapeHtml(String(waiting)) + '</span>' : ''),
    });
    return withAttrs(button, { 'aria-current': vm.channelId === channels.OVERVIEW ? 'true' : 'false' });
  }

  // The Overview's header: its name, where the team is hosted, and Team settings. Back shows under 720 px.
  function overviewHead(vm) {
    const name = words.teamName(vm.team);
    const owner = vm.team.role !== 'owner' && (vm.people || []).find((member) => member.role === 'owner'); // never "hosted by" yourself
    const where = vm.hostedHere ? jt('team.ov.subHere', '{team} · hosted on this PC', { team: name })
      : owner ? jt('team.ov.subBy', '{team} · hosted by {owner}', { team: name, owner: owner.display_name }) : name;
    const back = jt('team.chat.back', 'Back to the list');
    return '<header class="team-head">' + inv().actionButton({ plain: true, className: 'team-icon-btn team-back', ariaLabel: back, title: back, dataset: { 'team-tab-action': 'back' }, trustedHtml: BACK })
      + rail.showHtml(vm.team.team_id) + '<h2 class="team-head__name">' + escapeHtml(jt('team.ov.title', 'Overview')) + '</h2><span class="team-head__sub">' + escapeHtml(where) + '</span>'
      + '<div class="team-head__actions">' + tabButton('open-settings', jt('team.tab.teamSettings', 'Team settings')) + '</div></header>';
  }

  // The Overview's People rows (the same mini-avatar, name and quiet fact as the column's), online first; null before any list is read.
  // D1 B (TEAM_SPRITES_OVERVIEW_SPEC): the current member's row includes a "Change icon" link (disabled with reason offline).
  function peopleRows(vm) {
    const members = peopleOf(vm);
    if (!members) return null;
    const offline = vm.team.state !== 'online';
    const reason = offline ? jt('settings.team.profile.offline', 'Connect to the team to change this.') : '';
    return members.map((member) => {
      const edit = member.member_id === vm.team.member_id
        ? inv().actionButton({ plain: true, className: 'team-ov__link team-ov-people__edit', label: jt('team.ov.changeIcon', 'Change icon'),
          disabled: offline, ...(reason ? { title: reason } : {}), dataset: { 'team-action': 'ov-avatar' } })
        : '';
      return { key: member.member_id, html: withAttrs(personRow(vm, member, presenceKnown(vm), edit), { 'data-ov-key': member.member_id }) };
    });
  }

  // ------------------------------------------------------------ main area

  function subLine(vm) {
    if (vm.memberCount === 1) return jt('team.chat.subOnlyYou', 'Everyone on this team · only you so far');
    if (!vm.memberCount) return jt('team.chat.subEveryone', 'Everyone on this team');
    return jtn('team.chat.subPeople', vm.memberCount, {}, 'Everyone on this team · {count} person', 'Everyone on this team · {count} people');
  }

  // The New message or New channel view's header: its name (a project's New channel view names the project) and Close (Esc does the same).
  function newHeadHtml(vm) {
    const back = jt('team.chat.back', 'Back to the list');
    const close = jt('team.dm.close', 'Close (Esc)');
    const title = vm.channelId !== channels.NEW_CHANNEL ? jt('team.dm.heading', 'New message') : vm.newProject
      ? jt('team.psub.newHead', 'New channel in {project}', { project: vm.newProject.name || jt('team.psub.thisProject', 'this project') }) : jt('team.channels.new', 'New channel');
    return '<header class="team-head">' + inv().actionButton({ plain: true, className: 'team-icon-btn team-back', ariaLabel: back, title: back, dataset: { 'team-tab-action': 'back' }, trustedHtml: BACK })
      + rail.showHtml(vm.team.team_id) + '<h2 class="team-head__name">' + escapeHtml(title) + '</h2><div class="team-head__actions">'
      + inv().actionButton({ plain: true, className: 'team-icon-btn', ariaLabel: close, title: close, dataset: { 'team-tab-action': 'dm-close' }, trustedHtml: CLOSE }) + '</div></header>';
  }

  // A member's name in a sentence: "you" for this member, else the display name.
  function memberName(vm, id) {
    if (id && id === vm.team.member_id) return jt('team.channels.you', 'you');
    const known = (vm.presence || vm.people || []).find((m) => m.member_id === id);
    return known && known.display_name ? known.display_name : jt('team.chat.formerMember', 'Former member');
  }

  // Who archived the channel and when, from its last `archived` change; '' for a channel that is not archived.
  function archivedLine(vm, row) {
    if (!row.archived) return '';
    const made = (Array.isArray(row.changes) ? row.changes : []).filter((c) => c && c.kind === 'archived').pop();
    const by = (made && made.by) || row.archived_by;
    const at = made ? (typeof made.at === 'number' ? made.at : Date.parse(made.at)) : NaN;
    if (!by || !Number.isFinite(at)) return jt('team.channels.archivedPlain', 'Archived');
    return jt('team.channels.archivedBy', 'Archived {date} by {name}', { date: words.dateText(at, true), name: memberName(vm, by) });
  }

  // A project channel's or sub-channel's audience (row 223 F5): who can read it is the project's members, not the team.
  function audienceLine(vm, row) {
    const project = vm.channelProject;
    if (!project || !project.name || !Array.isArray(row.audience)) return subLine(vm);
    return jtn('team.psub.audience', row.audience.length, { project: project.name }, 'Everyone in {project} · {count} person', 'Everyone in {project} · {count} people');
  }

  // The sub line of a channel: the archived note, the topic, then who is in it. Untrusted text is escaped.
  function channelSub(vm) {
    const row = vm.row;
    const inProject = Boolean(row) && (row.kind === 'project' || row.kind === 'project_sub');
    if (!row || (row.kind !== 'team' && row.kind !== 'channel' && !inProject)) return escapeHtml(subLine(vm));
    const parts = [];
    const archived = archivedLine(vm, row);
    if (archived) parts.push(escapeHtml(archived));
    if (row.topic) parts.push('<span class="team-head__topic" dir="auto">' + escapeHtml(row.topic) + '</span>');
    parts.push(escapeHtml(inProject ? audienceLine(vm, row) : subLine(vm)));
    return parts.join(' · ');
  }

  // The narrow header's one line (audit N2): which team (and project) this channel is in, and how many can read it.
  function compactLine(vm) {
    const row = vm.row;
    const project = vm.channelProject;
    const scoped = Boolean(project && project.name && row && Array.isArray(row.audience));
    const team = scoped ? words.teamName(vm.team) + ' · ' + project.name : words.teamName(vm.team);
    const count = scoped ? row.audience.length : vm.memberCount;
    if (count === 1 && !scoped) return jt('team.chat.compactOnlyYou', '{team} · only you so far', { team });
    if (!count) return team;
    return jtn('team.chat.compactPeople', count, { team }, '{team} · {count} person', '{team} · {count} people');
  }

  // The shown channel's name, or a direct conversation's: the dot for one person, the names (cut, the full list in
  // the tooltip) and the standing line in the sub line's place, shown at every width. A rename or topic edit that is open
  // takes the name's or the sub line's place.
  function headName(vm) {
    if (!vm.direct) {
      const editing = channelMenu.editHtml(vm.channelUi && vm.channelUi.edit);
      return (editing && editing.name ? editing.name : '<h2 class="team-head__name" dir="auto">#' + escapeHtml(vm.channelName(vm.channelId)) + '</h2>')
        + (editing ? editing.sub : '<span class="team-head__sub">' + channelSub(vm) + '</span><span class="team-head__compact" dir="auto">' + escapeHtml(compactLine(vm)) + '</span>');
    }
    const names = vm.titleOf(vm.channelId);
    return personDot(vm, vm.direct, true) + '<h2 class="team-head__name" dir="auto" title="' + escapeHtml(names) + '">' + escapeHtml(names) + '</h2>'
      + '<span class="team-head__sub" data-standing="true">' + escapeHtml(jt('team.dm.standing', 'The team’s host can read direct messages.')) + '</span>';
  }

  function headHtml(vm) {
    if (projectColumn.isPage(vm.channelId)) return ''; // the project page and conversation draw their own header
    if (vm.channelId === channels.OVERVIEW) return overviewHead(vm);
    if (vm.channelId === channels.NEW || vm.channelId === channels.NEW_CHANNEL) return newHeadHtml(vm);
    const level = notifyText(vm.notify);
    const bell = jt('team.chat.notify.label', 'Notifications: {level}', { level });
    const back = vm.searching ? jt('team.search.back', 'Back to the results') : jt('team.chat.back', 'Back to the list');
    const search = vm.direct ? jt('team.find.dmButton', 'Find in conversation (Ctrl+F)') : jt('team.find.channelButton', 'Find in channel (Ctrl+F)');
    const options = jt('team.channels.menu.label', 'Channel options');
    const manage = !vm.direct && vm.row && (vm.row.kind === 'team' || vm.row.kind === 'channel' || vm.row.kind === 'project' || vm.row.kind === 'project_sub') ? inv().actionButton({ plain: true, className: 'team-icon-btn', domId: channelMenu.BUTTON_ID,
      ariaLabel: options, title: options, ariaHaspopup: 'menu', ariaExpanded: Boolean(vm.channelUi && vm.channelUi.menuOpen), dataset: { 'team-tab-action': 'channel-menu' }, trustedHtml: channelMenu.DOTS }) : '';
    return '<header class="team-head">' + inv().actionButton({
      plain: true, className: 'team-icon-btn team-back', ariaLabel: back, title: back, dataset: { 'team-tab-action': 'back' }, trustedHtml: BACK,
    }) + rail.showHtml(vm.team.team_id) + headName(vm) + '<div class="team-head__actions">' + catchUpButton(vm) + pins.buttonHtml(vm) + inv().actionButton({ plain: true, className: 'team-icon-btn', ariaLabel: search, title: search,
        dataset: { 'team-tab-action': 'search' }, trustedHtml: SEARCH }) + inv().actionButton({
        plain: true, className: 'team-icon-btn', domId: 'teamNotifyButton', ariaLabel: bell, title: bell, ariaHaspopup: 'menu',
        ariaExpanded: vm.notifyOpen === true, dataset: { 'team-tab-action': 'notify' }, trustedHtml: vm.notify === 'none' ? BELL_OFF : BELL, disabled: vm.notifyReady === false,
      }) + manage + '</div></header>';
  }

  // The words for a team that is not connected ('' when it is); the banner's, and search's when offline.
  function hostWords(team) {
    if (team.state === 'connecting') return jt('team.tab.banner.connecting', 'Connecting…');
    if (team.state === 'reconnecting') return jt('team.tab.banner.reconnecting', 'Reconnecting…');
    if (team.state !== 'offline') return '';
    const time = words.formatTime(Number(team.since));
    return time ? jt('team.tab.banner.offline', 'Offline since {time}. Jenny keeps trying to reconnect.', { time }) : words.connectionText('offline');
  }

  // The connection line under the header (as built in 1g-2), then a sentence for a failed header action.
  function bannerHtml(vm) {
    const text = hostWords(vm.team);
    const banner = text ? inv().statusRow({ tone: TONES[vm.team.state], message: text, ariaLive: 'polite', className: 'team-banner' }) : '';
    const note = vm.errors.head ? '<p class="team-head-note team-set-note" role="status" data-team-head-note>' + escapeHtml(vm.errors.head) + '</p>' : '';
    return banner + note;
  }

  // The frame for one shown channel. Region roots stay for as long as that channel is shown.
  function frameHtml(vm) {
    const channelId = String(vm.channelId || '');
    const channelKind = channelId.startsWith('chan_dm_') ? 'dm' : (projectColumn.isPage(channelId) ? 'project-page' : '');
    const teamId = String((vm.team && vm.team.team_id) || '');
    return '<div class="team-shell" data-team-state="' + escapeHtml(vm.state) + '" data-screen="' + escapeHtml(vm.screen) + '"'
      + (teamId ? ' data-team-id="' + escapeHtml(teamId) + '"' : '')
      + (channelId ? ' data-channel-id="' + escapeHtml(channelId) + '"' : '')
      + (channelKind ? ' data-channel-kind="' + escapeHtml(channelKind) + '"' : '') + '>'
      + '<nav class="team-panel" id="' + PANEL_ID + '" aria-label="' + escapeHtml(jt('team.tab.panelLabel', 'Team and people')) + '">'
      + '<div class="team-slot" data-team-region="panel-head"></div><div class="team-slot" data-team-region="search"></div>'
      + '<div class="team-slot" data-team-region="lists"></div></nav>'
      + '<div class="team-main team-main--chat">'
      + '<div class="team-slot" data-team-region="head"></div>'
      + '<div class="team-slot" data-team-region="banner"></div>'
      + '<div class="team-slot" data-team-region="export"></div>'
      + '<div class="team-notice" data-team-region="notice"></div>'
      + (projectColumn.isPage(vm.channelId) ? '<div class="team-project-root" data-team-region="project"></div>'
        : vm.channelId === channels.OVERVIEW ? '<div class="team-ov" data-team-region="overview"></div>'
          : vm.channelId === channels.NEW || vm.channelId === channels.NEW_CHANNEL ? '<div class="team-pick-root" data-team-region="picker"></div>'
          : '<div class="team-timeline" data-team-region="timeline"></div><div class="team-composer-root" data-team-region="composer"></div>')
      + '</div></div>';
  }

  // ------------------------------------------------------- whole-view states

  // One heading, one paragraph and at most one button (this PC's stopped server is a page of its own: `page`); nothing
  // from the team is shown. A pending team adds one line with this device's key, from main, never from the host.
  function stateContent(vm) {
    const team = vm.team;
    const name = words.teamName(namedTeam(team, vm.host) || { team_name: vm.host && vm.host.team_name });
    const settings = tabButton('open-settings', jt('team.tab.openSettings', 'Open Team settings'));
    // E64: Force local holds this team (or, with no team row, the server here): the owner's state line, no composer.
    if (vm.state === 'force_local' || (!team && vm.host && vm.host.force_local === true)) return { heading: words.forceLocalText(), copy: '', button: settings };
    switch (vm.state) {
      case 'pending':
        return { heading: jt('team.tab.pending.heading', 'Waiting to be let in'),
          // The team's name may not be known yet; that case has its own sentence so every language reads right.
          copy: team.team_name
            ? jt('team.tab.pending.copy', 'Your invite to {team} was accepted on this PC. The owner has to let you in before anything is shown. You can keep using Jenny as usual.', { team: name })
            : jt('team.tab.pending.copyUnnamed', 'Your invite to this team was accepted on this PC. The owner has to let you in before anything is shown. You can keep using Jenny as usual.'),
          key: words.ownKeyText(team),
          button: tabButton('cancel-request', jt('settings.team.joined.cancel', 'Cancel request'), { variant: 'ghost', teamId: team.team_id, disabled: vm.isBusy('leave:' + team.team_id) }),
          // Its host did not answer Cancel request: the words and the button Settings has for that.
          ...(vm.unreachable === team.team_id ? { after: '<p>' + escapeHtml(jt('settings.team.joined.offlineRemoval', 'Removing it takes its channels, shared projects and your key for it off this PC. You stay on its member list until its owner removes you, and you can only come back with a new invite.')) + '</p>'
            + tabButton('remove-unreachable', jt('settings.team.joined.removeAction', 'Remove from this PC'), { teamId: team.team_id, disabled: vm.isBusy('leave:' + team.team_id) }) } : {}) };
      case 'revoked':
        return { heading: jt('team.tab.revoked.heading', 'You no longer have access to {team}', { team: name }),
          copy: jt('team.tab.revoked.copy', 'This device was removed from the team. Your own chats are untouched. To come back, ask the owner for a new invite.'),
          button: tabButton('remove-team', jt('settings.team.joined.remove', 'Remove this team'), { variant: 'ghost', teamId: team.team_id, disabled: vm.isBusy('remove:' + team.team_id) }) };
      case 'update_required':
        return { heading: jt('team.tab.update.heading', 'Update Jenny to open {team}', { team: name }),
          copy: jt('team.tab.update.copy', 'The team’s server runs a newer version than this Jenny. Nothing is lost: update Jenny and it connects again.'), button: '' };
      case 'lost_owner':
        return { heading: jt('team.tab.lost.heading', 'This Jenny is not signed in to its team'),
          copy: jt('team.tab.lost.copy', 'This PC runs the server for {team}, but this Jenny has lost its place in it. Reclaim ownership in Settings.', { team: name }), button: settings };
      default:
        // Row 170: this PC's server, not running, gets a page of its own (renderer-team-server.js). A saved team file that
        // does not load (needs_repair) with no server here says so and points to Settings.
        if (vm.host && vm.host.deployed === true && (!team || serverDown(vm))) return { page: serverPage.tab.pageHtml(vm) };
        return { heading: name, copy: team ? words.repairText(team.reason) : '', button: settings };
    }
  }

  function stateHtml(vm) {
    const content = stateContent(vm);
    if (content.page) return '<div class="team-main">' + content.page + '</div>';
    return '<div class="team-main"><div class="team-state"><h2>' + escapeHtml(content.heading) + '</h2>' + (content.copy ? '<p>' + escapeHtml(content.copy) + '</p>' : '')
      + (content.key ? '<p>' + escapeHtml(content.key) + '</p>' : '') + content.button + settingsView.note(vm.errors.state) + (content.after || '') + '</div></div>';
  }

  // This PC's own server is not running and the shown team is the one it serves: that row can only be offline, so the
  // server's page stands in for it (in the app the owner's membership loads at launch, so the row is there).
  function serverDown(vm) {
    const host = vm.host;
    return Boolean(vm.team && host && host.deployed === true && host.state !== 'running' && host.team_id === vm.team.team_id);
  }

  // True when the view is one whole-view state rather than a channel.
  function isWhole(vm) { return !vm.team || chatStore.LOCKED_STATES.has(vm.state) || serverDown(vm); }

  // A whole-view state. A gated team shows the column's head only, when there is another team to switch to.
  function shellHtml(vm) {
    const column = vm.team && vm.teamCount > 1
      ? '<nav class="team-panel" id="' + PANEL_ID + '" aria-label="' + escapeHtml(jt('team.tab.panelLabel', 'Team and people')) + '">' + panelHead(vm) + '</nav>' : '';
    return '<div class="team-shell" data-team-state="' + escapeHtml(vm.state) + '"' + (column ? '' : ' data-column="none"') + '>' + column + stateHtml(vm) + '</div>';
  }

  return { shellHtml, frameHtml, panelHeadHtml: (vm) => panelHead(vm, true), panelHtml, headHtml, bannerHtml, hostWords, isWhole, teamFact, notifyText, peopleRows, channelRow, directWith, jumpNames };
});
