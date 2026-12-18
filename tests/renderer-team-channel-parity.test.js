'use strict';

// new-test-file: Wave 2 Slice 2B (row 259) — Team Channels, DMs & Channel Threads parity:
// plain Copy / Copy as Markdown, F13 Send to Jenny (star icon + chatAskJenny), D2 A selection menu with
// Copy with source & Pin selection, C2 spellcheck/image-paste/dictation, Excel text+image paste guard, DM log help.

const test = require('node:test');
const assert = require('node:assert/strict');
const { dmChannelId } = require('../services/host/team-chat-schema');
const { OTHER, ME, DOT, MAYA, CHAN, flush, memberTeam, chatChannel, chatMember, message, msgId, overview, openChat,
  menu, key, openThreadChat, openThreadFrom, threadOf, rootMsg, reply } = require('./helpers/team-settings-harness');

const MEMBERS = [chatMember(ME, 'Olive Owner', { role: 'owner' }), chatMember(DOT, 'Dot'), chatMember(MAYA, 'Maya')];
const DM = dmChannelId([DOT, ME]);
const row = (h, seq, scope = '[data-team-region="timeline"]') => h.view.q(`${scope} .team-msg[data-message-id="${msgId(seq)}"]`);
const pickVal = (h, val) => menu(h)?.querySelector(`[data-value="${val}"]`) || null;
const rightClick = (h, el) => {
  const ev = new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 24, clientY: 32 });
  el.dispatchEvent(ev);
  return ev;
};

test('plain Copy and Copy as Markdown work in Channels, DMs, and Channel Threads (stripping mentions and edited label)', async (t) => {
  const editedAt = new Date(Date.parse(message(1).created_at) + 60_000).toISOString();
  const rich = message(1, { text: 'Hi <@member_maya>, check **this** now', mentions: [MAYA], edited_at: editedAt, rev: 2 });
  const dmRow = chatChannel({ channel_id: DM, kind: 'dm', participants: [DOT, ME].sort(), last_seq: 1 });
  const { h } = await openChat({
    members: MEMBERS,
    answers: {
      chatOverview: overview({ channels: [chatChannel(), dmRow], members: MEMBERS }),
      chatHistory: (p) => ({ ok: true, has_more: false, messages: [{ ...rich, channel_id: p.channel_id }] }),
    },
  });
  t.after(h.restore);

  // Channel: plain Copy strips Markdown & "edited", resolves @Maya; Copy as Markdown keeps **this** & resolves @Maya.
  row(h, 1).querySelector('[data-team-msg-action="more"]').click();
  pickVal(h, 'copy').click();
  await flush();
  assert.equal(h.copied.at(-1), 'Hi @Maya, check this now');
  assert.equal(h.view.q('.team-copied .inv-toast__message').textContent, 'Copied');
  row(h, 1).querySelector('[data-team-msg-action="more"]').click();
  pickVal(h, 'copy-markdown').click();
  await flush();
  assert.equal(h.copied.at(-1), 'Hi @Maya, check **this** now');

  // DM: offers Copy & Copy as Markdown too, and omits Send to Jenny.
  h.view.q(`[data-team-channel="${DM}"]`).click();
  await flush();
  row(h, 1).querySelector('[data-team-msg-action="more"]').click();
  assert.equal(pickVal(h, 'send-to-jenny'), null, 'Send to Jenny is omitted in DMs');
  pickVal(h, 'copy').click();
  await flush();
  assert.equal(h.copied.at(-1), 'Hi @Maya, check this now');
  row(h, 1).querySelector('[data-team-msg-action="more"]').click();
  pickVal(h, 'copy-markdown').click();
  await flush();
  assert.equal(h.copied.at(-1), 'Hi @Maya, check **this** now');

  // Thread: offers plain Copy and Copy as Markdown on replies.
  const th = await openThreadChat({
    members: MEMBERS,
    answers: {
      chatThread: { ok: true, root: rootMsg(), replies: [reply(3, { text: 'Reply for <@member_maya> with **bold**', mentions: [MAYA] })], has_more: false },
    },
  });
  t.after(th.h.restore);
  await openThreadFrom(th.h);
  row(th.h, 3, 'aside.team-thread').querySelector('[data-team-msg-action="more"]').click();
  pickVal(th.h, 'copy').click();
  await flush();
  assert.equal(th.h.copied.at(-1), 'Reply for @Maya with bold');
  row(th.h, 3, 'aside.team-thread').querySelector('[data-team-msg-action="more"]').click();
  pickVal(th.h, 'copy-markdown').click();
  await flush();
  assert.equal(th.h.copied.at(-1), 'Reply for @Maya with **bold**');
});

test('F13: Send to Jenny renders left star icon, calls chatAskJenny, opens thread with zero duplicate chatPost, and enforces permissions', async (t) => {
  const jennyReply = message(2, { author: { kind: 'jenny' }, text: 'Already answered' });
  const deletedMsg = message(3, { text: '', deleted: { by: DOT, at: new Date().toISOString() } });
  const { h } = await openChat({
    members: MEMBERS,
    messages: [message(1, { text: 'Forgot to tag Jenny' }), jennyReply, deletedMsg],
    answers: {
      chatAskJenny: (p) => ({ ok: true, message_id: p.message_id, root_id: p.message_id }),
      chatThread: (p) => ({ ok: true, root: message(1, { id: p.root_id, text: 'Forgot to tag Jenny' }), replies: [], has_more: false }),
    },
  });
  t.after(h.restore);

  // Live human message in channel: enabled with Jenny star SVG on the left.
  row(h, 1).querySelector('[data-team-msg-action="more"]').click();
  const askItem = pickVal(h, 'send-to-jenny');
  assert.ok(askItem, 'Send to Jenny listed on live human message');
  assert.equal(askItem.disabled, false);
  assert.ok(askItem.querySelector('.inv-context-menu-icon svg'), 'Jenny star logo rendered on left');
  askItem.click();
  await flush();
  assert.deepEqual(h.sent('chatAskJenny').map((c) => c.payload), [{ team_id: OTHER, channel_id: CHAN, message_id: msgId(1) }]);
  assert.equal(h.sent('chatPost').length, 0, 'zero duplicate human message posted');
  assert.ok(threadOf(h), 'thread opens to follow Jenny reply');
  assert.equal(h.sent('chatThread').at(-1).payload.root_id, msgId(1));

  // Omitted on Jenny replies and deleted messages.
  h.view.q('[data-team-thread-action="close"]').click();
  await flush();
  row(h, 2).querySelector('[data-team-msg-action="more"]').click();
  assert.equal(pickVal(h, 'send-to-jenny'), null, 'omitted on Jenny replies');
  key(h, h.window.document.activeElement, 'Escape');
  row(h, 3).querySelector('[data-team-msg-action="more"]').click();
  assert.equal(pickVal(h, 'send-to-jenny'), null, 'omitted on deleted messages');
  key(h, h.window.document.activeElement, 'Escape');

  // Offline disables with plain reason; archived disables with plain reason; read-only disables with plain reason.
  h.listeners.state({ teams: [memberTeam({ state: 'offline' })], host: { state: 'stopped' } });
  await flush();
  row(h, 1).querySelector('[data-team-msg-action="more"]').click();
  assert.equal(pickVal(h, 'send-to-jenny').disabled, true);
  assert.match(pickVal(h, 'send-to-jenny').textContent, /Available when the team is online\./);
  key(h, h.window.document.activeElement, 'Escape');

  const archived = 'chan_c_aaaaaaaaaaaaaaaa';
  const arch = await openChat({
    members: MEMBERS,
    answers: {
      chatOverview: overview({ channels: [chatChannel(), chatChannel({ channel_id: archived, kind: 'channel', name: 'old', archived: true, archived_by: ME })], members: MEMBERS }),
      chatHistory: (p) => ({ ok: true, has_more: false, messages: [message(1, { channel_id: p.channel_id })] }),
    },
  });
  t.after(arch.h.restore);
  arch.h.view.q('[data-team-tab-action="archived-fold"]').click();
  await flush();
  arch.h.view.q(`[data-team-channel="${archived}"]`).click();
  await flush();
  row(arch.h, 1).querySelector('[data-team-msg-action="more"]').click();
  assert.equal(pickVal(arch.h, 'send-to-jenny').disabled, true);
  assert.match(pickVal(arch.h, 'send-to-jenny').textContent, /Archived channels are read-only\./);
});

test('D2 A: selection Copy with source quotes only the selected text; Pin selection appears when a writable project exists', async (t) => {
  const P1 = 'project_alpha';
  const savedStore = globalThis.rendererTeamProjectStore;
  globalThis.rendererTeamProjectStore = { getProjectStore: () => ({ team: () => ({ projects: [{ id: P1, name: 'Alpha', role: 'writer' }] }) }) };
  t.after(() => { if (savedStore === undefined) delete globalThis.rendererTeamProjectStore; else globalThis.rendererTeamProjectStore = savedStore; });

  const { h } = await openChat({
    members: MEMBERS,
    messages: [message(1, { author: { kind: 'member', member_id: ME }, text: 'Alpha beta gamma' })],
  });
  t.after(h.restore);

  const p = row(h, 1).querySelector('.team-msg__text p');
  const range = h.window.document.createRange();
  range.setStart(p.firstChild, 6);
  range.setEnd(p.firstChild, 10);
  const sel = h.window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  rightClick(h, p);
  assert.ok(pickVal(h, 'pin-selection'), 'Pin selection to board… offered when writable project exists');
  pickVal(h, 'copy-with-source').click();
  await flush();
  assert.match(h.copied.at(-1), /^> \*\*Olive Owner\*\*, #team, \d{4}-\d{2}-\d{2}\n> beta$/);
  sel.removeAllRanges();
});

test('C2 + Dictation + Excel paste guard + DM screen-reader help text', async (t) => {
  const savedLive = globalThis.rendererDictationLive;
  const savedCtrl = globalThis.rendererDictationController;
  let dictOn = false;
  globalThis.rendererDictationLive = { isEnabled: () => dictOn };
  globalThis.rendererDictationController = { micButtonOptions: () => ({ title: 'Dictate: hold, or press Ctrl+Space', trustedHtml: '<svg></svg>' }) };
  t.after(() => {
    if (savedLive === undefined) delete globalThis.rendererDictationLive; else globalThis.rendererDictationLive = savedLive;
    if (savedCtrl === undefined) delete globalThis.rendererDictationController; else globalThis.rendererDictationController = savedCtrl;
  });

  const dmRow = chatChannel({ channel_id: DM, kind: 'dm', participants: [DOT, ME].sort(), last_seq: 1 });
  const { h } = await openChat({
    members: MEMBERS,
    answers: {
      chatOverview: overview({ channels: [chatChannel(), dmRow], members: MEMBERS }),
      chatHistory: (p) => ({ ok: true, has_more: false, messages: [message(1, { channel_id: p.channel_id })] }),
      chatUpload: (p) => ({ ok: true, attachment: { id: 'att_' + '1'.padStart(26, '0'), name: p.name, mime: p.type, size_bytes: 100, kind: 'image' } }),
    },
  });
  t.after(h.restore);

  // Composer attributes + dictation button (disabled when off, enabled when on).
  const input = h.view.q('[data-team-region="composer"] .team-composer__input');
  assert.equal(input.getAttribute('spellcheck'), 'true');
  assert.equal(input.getAttribute('data-composer-image-paste'), 'true');
  assert.equal(input.getAttribute('data-dictation-target'), 'team-channel');
  const mic = h.view.q('[data-team-region="composer"] [data-dictation-button]');
  assert.ok(mic, 'dictation mic button rendered in channel composer');
  assert.equal(mic.disabled, true);
  assert.match(mic.title, /Turn on dictation in Settings/);
  dictOn = true;
  h.listeners.state({ teams: [memberTeam()] });
  await flush();
  assert.equal(mic.disabled, false, 'mic enables when dictation is on');

  // Inline edit textarea has spellcheck="true".
  row(h, 1).focus();
  key(h, row(h, 1), 'e');
  assert.equal(row(h, 1).querySelector('.team-edit__input').getAttribute('spellcheck'), 'true');
  key(h, row(h, 1).querySelector('.team-edit__input'), 'Escape');

  // Excel paste guard: text/plain + image PNG does NOT hijack paste as attachment.
  const excelPaste = new h.window.Event('paste', { bubbles: true, cancelable: true });
  excelPaste.clipboardData = {
    files: [{ name: 'image.png', type: 'image/png', size: 100, arrayBuffer: async () => new ArrayBuffer(4) }],
    getData: (type) => (type === 'text/plain' ? 'ColA\tColB\n1\t2' : ''),
  };
  input.dispatchEvent(excelPaste);
  await flush();
  assert.equal(excelPaste.defaultPrevented, false, 'spreadsheet text+image paste stays text');
  assert.equal(h.sent('chatUpload').length, 0, 'no PNG uploaded when text/plain is non-empty');

  // Pure image paste (empty text/plain) DOES attach.
  const imgPaste = new h.window.Event('paste', { bubbles: true, cancelable: true });
  imgPaste.clipboardData = {
    files: [{ name: 'image.png', type: 'image/png', size: 100, arrayBuffer: async () => new ArrayBuffer(4) }],
    getData: () => '',
  };
  input.dispatchEvent(imgPaste);
  await flush();
  assert.equal(imgPaste.defaultPrevented, true, 'pure image paste attaches');
  assert.equal(h.sent('chatUpload').length, 1);

  // Channel log help includes "L copies a link"; DM log help omits it.
  assert.match(h.view.q('[data-team-log-help]').textContent, /L copies a link/);
  h.view.q(`[data-team-channel="${DM}"]`).click();
  await flush();
  assert.doesNotMatch(h.view.q('[data-team-log-help]').textContent, /L copies a link/);

  // Thread composer has data-dictation-target="team-thread" and mic button.
  const th = await openThreadChat();
  t.after(th.h.restore);
  await openThreadFrom(th.h);
  const thInput = threadOf(th.h).querySelector('.team-composer__input');
  assert.equal(thInput.getAttribute('spellcheck'), 'true');
  assert.equal(thInput.getAttribute('data-composer-image-paste'), 'true');
  assert.equal(thInput.getAttribute('data-dictation-target'), 'team-thread');
  assert.ok(threadOf(th.h).querySelector('[data-dictation-button]'));
});
