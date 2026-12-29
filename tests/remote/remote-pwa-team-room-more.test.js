'use strict';

// Reactions, files and guided answers in a team conversation on the phone (row 277, Wave 5): the chips and the sheet
// behind a long press, picking, sending and opening files, and "Deny and say why" in the approval tray.
// new-test-file: a new surface; the room's earlier test files are about reading, drafts and write access.

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { createRemoteState } = require('../../renderer/remote/remote-state');
const { jt } = require('../../renderer/remote/remote-i18n');
const { createTeamRoomView } = require('../../renderer/remote/views/team-room-view');
const { createTeamThreadView } = require('../../renderer/remote/views/team-thread-view');
const {
  TEAM, PROJECT, SESSION, CHAN_TEAM, MSG1, TEAM_ROW, READ_ROW, CHANNEL_ROOM, DM_ROOM, PROJECT_ROOM, settle, deferred, snapshot,
} = require('./helpers/team-room-rig');

const MSG2 = `msg_${'0'.repeat(25)}2`;
const FILE1 = `att_${'0'.repeat(25)}1`;
const FILE2 = `att_${'0'.repeat(25)}2`;
const UP = '\u{1F44D}';
const PARTY = '\u{1F389}';
const MIB = 1024 * 1024;

const APPROVAL = {
  approval_id: 'appr_1', decision_revision: 'drev_1', stream_id: 'stream_1', call_id: 'call_1', tool_name: 'write_file', summary: 'Write notes.md', asked_by: 'Ana', parked: false, can_answer: true, second_eyes: false,
  exact: { fields: [{ name: 'path', text: 'notes.md' }], complete: true },
  display_digest: 'c'.repeat(64),
};

const channelRow = (extra = {}) => ({
  message_id: MSG1, seq: 1, author_name: 'Ana', text: 'lunch at one?', at: '2026-12-09T10:00:00Z', ...extra,
});
const msg = (id, role, text, extra = {}) => ({ message_id: id, role, created_at: '2026-12-09T10:00:00Z', text, ...extra });
const refusal = (reason, detail = '') => Object.assign(new Error(reason), { reason, detail });

function rig({
  handlers = {}, teams = [TEAM_ROW], full = true, messages = [channelRow()],
} = {}) {
  const dom = new JSDOM('<!doctype html><body><div class="rp-app"><div id="host"></div></div></body>', { pretendToBeVisual: true });
  const win = dom.window;
  const state = createRemoteState({ storage: { getItem: () => null, setItem() {}, removeItem() {} } });
  state.set({
    phase: 'ready', connection: 'open', teams, full: full ? { state: 'on' } : null, bootstrap: { capabilities: { team: true }, teams_summary: teams },
  });
  const calls = [];
  const uploads = [];
  const urls = { made: [], revoked: [] };
  const copied = [];
  win.URL.createObjectURL = () => { urls.made.push(`blob:${urls.made.length}`); return urls.made.at(-1); };
  win.URL.revokeObjectURL = (url) => urls.revoked.push(url);
  Object.defineProperty(win.navigator, 'clipboard', { value: { writeText: async (text) => { copied.push(text); } } });
  const defaults = {
    'team.project.conversation.snapshot': () => snapshot(),
    'team.channel.messages': () => ({ messages, has_more: false }),
    'team.project.thread.read': () => ({ thread: { root_id: 'm1', root_kind: 'message', reply_count: 1, replies: [] } }),
  };
  const transport = {
    async command(operation, params) {
      calls.push({ operation, params });
      const handler = handlers[operation] || defaults[operation];
      return handler ? handler(params) : {};
    },
    async upload(request) {
      uploads.push(request);
      return handlers.upload ? handlers.upload(request) : { asset_id: `rasset_${uploads.length}` };
    },
    async asset(id) { calls.push({ operation: 'asset', params: id }); return new win.Blob(['x']); },
  };
  const navCalls = [];
  const nav = {
    go: (route, params) => navCalls.push([route, params]), back() {}, setHeader() {}, refresh: async () => {},
  };
  const doc = win.document;
  const host = doc.getElementById('host');
  const page = doc.querySelector('.rp-app');
  const q = (selector) => page.querySelector(selector);
  const all = (selector) => [...page.querySelectorAll(selector)];
  const ops = () => calls.filter((call) => !/(snapshot|channel\.messages|list|thread\.read)$/.test(call.operation));
  const sheet = () => all('[data-role="sheet"]').filter((node) => !node.parentElement.hasAttribute('data-leaving')).at(-1) || null;
  const control = () => q('[data-role="field"] .inv-text-field-control');
  const type = (text, node = control()) => {
    node.value = text;
    node.dispatchEvent(new win.Event('input', { bubbles: true }));
  };
  const hold = (node) => node.dispatchEvent(new win.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  const file = (name, size = 3) => {
    const made = new win.File(['abc'], name);
    Object.defineProperty(made, 'size', { value: size });
    return made;
  };
  const pick = (files) => {
    const input = q('input[type="file"]');
    Object.defineProperty(input, 'files', { configurable: true, value: files });
    input.dispatchEvent(new win.Event('change'));
  };
  return {
    win, doc, state, host, q, all, calls, ops, uploads, urls, copied, navCalls, sheet, control, type, hold, file, pick,
    ctx: { state, transport, nav, jt },
    problem: () => q('[data-role="field-error"]').textContent,
    async send() { q('[data-action="send"]').click(); await settle(); },
  };
}

async function open(create, params, options) {
  const r = rig(options);
  r.view = create(r.ctx);
  r.view.mount(r.host, params);
  await settle();
  return r;
}
const room = (params, options) => open(createTeamRoomView, params, options);
const thread = (params, options) => open(createTeamThreadView, params, options);
const THREAD = {
  kind: 'channel', room_kind: 'channel', team_id: TEAM, channel_id: CHAN_TEAM, root_id: MSG1, name: 'Team', can_write: true, root: { author: 'Ana', text: 'root' },
};
const chips = (r) => r.all('.rp-react');
// JSDOM's selectors cannot match a character outside the basic plane, so the attribute is compared.
const cellOf = (r, emoji) => [...r.sheet().querySelectorAll('.rp-emoji')].find((cell) => cell.getAttribute('data-key') === `emoji:${emoji}`);

// ---- reactions ----

test('the page offers the team’s own emoji, in the team’s own order', () => {
  const { REACTION_EMOJI } = require('../../renderer/remote/views/team-room-reactions');
  assert.deepEqual([...REACTION_EMOJI], [...require('../../services/host/team-chat-emoji').REACTION_EMOJI]);
});

test('reactions stand under the text, a tap changes the count at once and sends once', async () => {
  const gate = deferred();
  const r = await room(CHANNEL_ROOM, {
    full: false,
    messages: [channelRow({ reactions: [{ emoji: UP, count: 2, mine: false }, { emoji: PARTY, count: 1, mine: true }] })],
    handlers: { 'team.channel.react': () => gate.promise },
  });
  assert.deepEqual(chips(r).map((chip) => [chip.textContent, chip.getAttribute('aria-pressed')]), [[`${UP} 2`, 'false'], [`${PARTY} 1`, 'true']]);
  const chip = chips(r)[0];
  chip.click();
  chip.click();
  await settle();
  assert.deepEqual(r.ops().map((call) => [call.operation, call.params]), [
    ['team.channel.react', { team_id: TEAM, channel_id: CHAN_TEAM, message_id: MSG1, emoji: UP, on: true }],
  ]);
  assert.equal(chips(r)[0], chip, 'the chip under the finger stays the same node');
  assert.equal(chip.textContent, `${UP} 3`);
  assert.equal(chip.getAttribute('aria-pressed'), 'true');
  gate.resolve({ rev: 2 });
  await settle();
  assert.equal(chips(r)[0].textContent, `${UP} 3`, 'the count stays once the PC agreed');
  // taking the only one of a kind back takes its chip away
  chips(r)[1].click();
  await settle();
  assert.equal(r.ops()[1].params.on, false);
});

test('a refused reaction goes back and says the team’s words', async () => {
  const r = await room(DM_ROOM, {
    messages: [channelRow({ reactions: [{ emoji: UP, count: 1, mine: false }] })],
    handlers: { 'team.channel.react': () => { throw refusal('desktop_only', 'reactions_full'); } },
  });
  chips(r)[0].click();
  await settle();
  assert.equal(chips(r)[0].textContent, `${UP} 1`);
  assert.equal(chips(r)[0].getAttribute('aria-pressed'), 'false');
  assert.equal(r.problem(), 'This message cannot hold more reactions.');
});

test('a project chat reacts only on people’s messages, and only with Full control', async () => {
  const rows = () => snapshot({
    messages: [
      msg('m1', 'user', 'hello', { kind: 'team_message', author_name: 'Ana', reactions: [{ emoji: UP, count: 1, mine: false }] }),
      msg('m2', 'assistant', 'Done', { reactions: [{ emoji: UP, count: 1, mine: false }] }),
    ],
  });
  const r = await room(PROJECT_ROOM, { handlers: { 'team.project.conversation.snapshot': rows } });
  assert.equal(chips(r).length, 1);
  chips(r)[0].click();
  await settle();
  assert.deepEqual(r.ops().map((call) => [call.operation, call.params]), [
    ['team.project.message.react', { team_id: TEAM, project_id: PROJECT, session_id: SESSION, message_id: 'm1', emoji: UP, on: true }],
  ]);
  r.hold(r.all('[data-role="msg"]')[1]);
  assert.equal(r.sheet().querySelector('.rp-emoji'), null, 'Jenny’s reply takes no reactions');
  assert.ok(r.sheet().querySelector('[data-key="copy"]'));

  const plain = await room(PROJECT_ROOM, { full: false, handlers: { 'team.project.conversation.snapshot': rows } });
  assert.equal(chips(plain).length, 0);
  plain.hold(plain.q('[data-role="msg"]'));
  assert.equal(plain.sheet(), null, 'the chat stays as it was without Full control');
  assert.equal(plain.q('[data-action="add-files"]'), null);
});

test('a reader sees reactions and cannot press them, with the reason', async () => {
  const r = await room(CHANNEL_ROOM, { teams: [READ_ROW], messages: [channelRow({ reactions: [{ emoji: UP, count: 1, mine: false }] })] });
  assert.equal(chips(r)[0].disabled, true);
  chips(r)[0].click();
  r.hold(r.q('[data-role="msg"]'));
  const cells = [...r.sheet().querySelectorAll('.rp-emoji')];
  assert.ok(cells.every((cell) => cell.disabled));
  assert.match(r.sheet().textContent, /You can read this channel\./);
  await settle();
  assert.deepEqual(r.ops(), []);
});

test('holding a message opens its sheet: emoji, Copy text and the side thread', async () => {
  let refuse = true;
  const r = await room(CHANNEL_ROOM, {
    messages: [channelRow({ reply_count: 2 })],
    handlers: { 'team.channel.react': () => { if (refuse) throw refusal('desktop_only', 'chat_archived'); return { rev: 3 }; } },
  });
  const node = r.q('[data-role="msg"]');
  assert.equal(node.getAttribute('tabindex'), '0');
  assert.equal(node.getAttribute('aria-haspopup'), 'dialog');
  r.hold(node);
  assert.equal(r.sheet().querySelectorAll('.rp-emoji').length, 41);
  cellOf(r, PARTY).click();
  await settle();
  assert.equal(r.sheet().querySelector('[role="status"]').textContent, 'This channel is archived.', 'a refusal keeps the sheet');
  assert.equal(chips(r).length, 0);
  refuse = false;
  cellOf(r, PARTY).click();
  await settle();
  assert.equal(r.sheet(), null, 'success closes it');
  assert.equal(chips(r)[0].textContent, `${PARTY} 1`);

  r.q('[data-role="msg"]').dispatchEvent(new r.win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  r.sheet().querySelector('[data-key="copy"]').click();
  await settle();
  assert.deepEqual(r.copied, ['lunch at one?']);
  assert.equal(r.sheet(), null);
  r.q('[data-action="open-thread"]').dispatchEvent(new r.win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  assert.equal(r.sheet(), null, 'Enter on a button inside the message is that button’s own');
  r.hold(r.q('[data-role="msg"]'));
  r.sheet().querySelector('[data-key="thread"]').click();
  assert.equal(r.navCalls.at(-1)[0], 'team-thread');
});

test('a deleted message has no sheet, and leaving the room closes an open one', async () => {
  const gone = await room(PROJECT_ROOM, {
    handlers: { 'team.project.conversation.snapshot': () => snapshot({ messages: [msg('m1', 'user', '', { kind: 'team_message', deleted: true, reactions: [{ emoji: UP, count: 1, mine: false }] })] }) },
  });
  assert.equal(chips(gone).length, 0);
  gone.hold(gone.q('[data-role="msg"]'));
  assert.equal(gone.sheet(), null);
  const r = await room(CHANNEL_ROOM);
  r.hold(r.q('[data-role="msg"]'));
  r.view.unmount();
  assert.equal(r.sheet(), null);
});

// ---- files ----

const withFiles = [channelRow({
  files: [
    { file_id: FILE1, name: 'plan.png', size: 2 * MIB, image: true },
    { file_id: FILE2, name: '<img src=x>.txt', size: 2048, image: false },
  ],
})];
const fileRows = (r) => r.all('.rp-tfile');

test('a message’s files are rows of name and size, drawn only with Full control', async () => {
  const r = await room(CHANNEL_ROOM, { messages: withFiles });
  assert.deepEqual(fileRows(r).map((row) => [...row.querySelectorAll('span.rp-tfile__t, span.rp-tfile__size')].map((node) => node.textContent)), [
    ['plan.png', '2.0 MB'], ['<img src=x>.txt', '2 KB'],
  ]);
  assert.equal(r.host.querySelector('img'), null);
  const plain = await room(CHANNEL_ROOM, { messages: withFiles, full: false });
  assert.equal(fileRows(plain).length, 0);
});

test('a picture opens as a picture and its address is freed with the sheet', async () => {
  const r = await room(CHANNEL_ROOM, { messages: withFiles, handlers: { 'team.channel.file': () => ({ kind: 'image', mime: 'image/png', asset_id: 'rasset_9' }) } });
  fileRows(r)[0].click();
  fileRows(r)[0].click();
  await settle();
  assert.deepEqual(r.ops().map((call) => [call.operation, call.params]), [
    ['team.channel.file', { team_id: TEAM, channel_id: CHAN_TEAM, file_id: FILE1, name: 'plan.png' }],
    ['asset', 'rasset_9'],
  ]);
  assert.equal(r.sheet().querySelector('img').getAttribute('src'), 'blob:0');
  r.sheet().querySelector('[data-action="sheet-close"]').click();
  assert.deepEqual(r.urls.revoked, ['blob:0']);
});

test('a text file shows as plain text, another kind says to use the PC, and a refusal is said in the sheet', async () => {
  let answer = { kind: 'text', text: '<b>bold</b>', truncated: true };
  const r = await room(CHANNEL_ROOM, {
    messages: withFiles,
    handlers: { 'team.channel.file': () => { if (answer instanceof Error) throw answer; return answer; } },
  });
  const look = async () => {
    fileRows(r)[1].click();
    await settle();
    const shown = r.sheet();
    shown.querySelector('[data-action="sheet-close"]').click();
    return shown;
  };
  const text = await look();
  assert.equal(text.querySelector('pre').textContent, '<b>bold</b>');
  assert.equal(text.querySelector('b'), null);
  assert.match(text.textContent, /Only the first part is shown\./);
  answer = { kind: 'other' };
  assert.match((await look()).textContent, /Open it on your PC\./);
  answer = refusal('team_unavailable');
  assert.match((await look()).textContent, /Your PC cannot reach the team right now\./);
});

test('files wait above the field, need words, and go up one after another before one post', async () => {
  const gates = [];
  const r = await room(CHANNEL_ROOM, {
    handlers: {
      upload: () => { const gate = deferred(); gates.push(gate); return gate.promise; },
      'team.channel.send_files': () => ({ message_id: MSG2 }),
    },
  });
  assert.equal(r.q('input[type="file"]').multiple, true);
  assert.equal(r.q('input[type="file"]').getAttribute('accept'), '');
  const files = [r.file('one.pdf', 10), r.file('two.zip', 20)];
  r.pick(files);
  assert.deepEqual(r.all('.rp-tpick .rp-tfile__t').map((node) => node.textContent), ['one.pdf', 'two.zip']);
  assert.equal(r.control().getAttribute('placeholder'), 'Say what this is');
  assert.equal(r.q('[data-action="send"]').disabled, true);
  r.type('the numbers');
  assert.equal(r.q('[data-action="send"]').disabled, false);
  await r.send();
  r.q('[data-action="send"]').click();
  assert.equal(r.problem(), 'Sending 1 of 2');
  assert.equal(r.q('[data-action="add-files"]').disabled, true);
  gates[0].resolve({ asset_id: 'rasset_a' });
  await settle();
  assert.equal(r.problem(), 'Sending 2 of 2');
  gates[1].resolve({ asset_id: 'rasset_b' });
  await settle();
  assert.deepEqual(r.uploads, files.map((file) => ({
    kind: 'raw', name: file.name, scope: 'team_file', targetId: '', bytes: file,
  })));
  assert.deepEqual(r.ops().map((call) => [call.operation, call.params]), [
    ['team.channel.send_files', { team_id: TEAM, channel_id: CHAN_TEAM, text: 'the numbers', asset_ids: ['rasset_a', 'rasset_b'] }],
  ]);
  assert.equal(r.all('.rp-tpick').length, 0);
  assert.equal(r.control().value, '');
  assert.equal(r.problem(), '');
  assert.match(r.control().getAttribute('placeholder'), /^Message/);
  // without files a post goes as before
  r.type('thanks');
  await r.send();
  assert.equal(r.ops().at(-1).operation, 'team.channel.post');
});

test('a file that reached the PC before the connection dropped is not uploaded twice', async () => {
  let drop = true;
  const gates = [() => ({ asset_id: 'rasset_a' }), () => { if (drop) throw refusal('network', ''); return { asset_id: 'rasset_b' }; }];
  const r = await room(DM_ROOM, { handlers: { upload: ({ name }) => gates[name === 'one.pdf' ? 0 : 1]() } });
  r.pick([r.file('one.pdf'), r.file('two.pdf')]);
  r.type('here');
  await r.send();
  drop = false;
  await r.send();
  assert.deepEqual(r.uploads.map((given) => given.name), ['one.pdf', 'two.pdf', 'two.pdf']);
  assert.deepEqual(r.ops().at(-1).params.asset_ids, ['rasset_a', 'rasset_b']);
});

test('a failed send keeps the files and the words, and a second try uploads again', async () => {
  let fail = true;
  const r = await room(DM_ROOM, {
    handlers: { 'team.channel.send_files': () => { if (fail) throw refusal('desktop_only', 'upload_limit'); return { message_id: MSG2 }; } },
  });
  r.pick([r.file('one.pdf')]);
  r.type('here');
  await r.send();
  assert.equal(r.problem(), 'The team has no room left for files.');
  assert.equal(r.all('.rp-tpick').length, 1);
  assert.equal(r.control().value, 'here');
  fail = false;
  await r.send();
  assert.equal(r.uploads.length, 2);
  assert.equal(r.all('.rp-tpick').length, 0);
});

test('at most eight files of 4 MB each, said before anything is read; one can be taken back', async () => {
  const r = await room(CHANNEL_ROOM);
  r.pick([r.file('big.bin', 4 * MIB + 1), r.file('fits.bin', 4 * MIB)]);
  assert.deepEqual(r.all('.rp-tpick .rp-tfile__t').map((node) => node.textContent), ['fits.bin']);
  assert.equal(r.problem(), 'big.bin is too big. A file can be 4 MB at most.');
  r.pick(Array.from({ length: 9 }, (_, index) => r.file(`f${index}`)));
  assert.equal(r.all('.rp-tpick').length, 8);
  assert.equal(r.problem(), 'Up to 8 files at a time.');
  const remove = r.q('.rp-tpick button');
  assert.equal(remove.getAttribute('aria-label'), 'Remove fits.bin');
  remove.click();
  assert.equal(r.all('.rp-tpick').length, 7);
  assert.equal(r.uploads.length, 0);
});

test('leaving the room or the thread stops a sending with files: no more uploads, no post (JB-519)', async () => {
  for (const show of [(extra) => room(CHANNEL_ROOM, extra), (extra) => thread(THREAD, extra)]) {
    const gates = [];
    const handlers = { upload: () => { const gate = deferred(); gates.push(gate); return gate.promise; } };
    const r = await show({ handlers });
    r.pick([r.file('one.pdf'), r.file('two.pdf')]);
    r.type('here');
    await r.send();
    r.view.unmount();
    gates[0].resolve({ asset_id: 'rasset_a' });
    await settle();
    assert.equal(gates.length, 1);
    assert.deepEqual(r.ops().filter((call) => /send_files|post/.test(call.operation)), []);
  }
});

test('leaving the room drops the files and keeps the words; a project chat takes none', async () => {
  const r = await room({ ...CHANNEL_ROOM, channel_id: 'chan_c_bbbbbbbbbbbbbbbb' });
  r.pick([r.file('one.pdf')]);
  r.type('later');
  r.view.unmount();
  r.view.mount(r.host, { ...CHANNEL_ROOM, channel_id: 'chan_c_bbbbbbbbbbbbbbbb' });
  await settle();
  assert.equal(r.control().value, 'later');
  assert.equal(r.all('.rp-tpick').length, 0);
  const project = await room(PROJECT_ROOM);
  assert.equal(project.q('[data-action="add-files"]'), null);
  assert.equal(project.q('input[type="file"]'), null);
});

test('the plus button follows Full control', async () => {
  const r = await room(CHANNEL_ROOM, { full: false, messages: withFiles });
  assert.equal(r.q('[data-action="add-files"]').hidden, true);
  r.state.set({ full: { state: 'on' } });
  assert.equal(r.q('[data-action="add-files"]').hidden, false);
  assert.equal(fileRows(r).length, 2);
});

test('a channel side thread shows files and reactions and sends files into the thread', async () => {
  const r = await thread(THREAD, {
    handlers: {
      'team.channel.messages': () => ({
        root: channelRow({ reactions: [{ emoji: UP, count: 1, mine: false }] }),
        messages: [channelRow({ message_id: MSG2, seq: 2, text: 'reply', files: withFiles[0].files })],
      }),
      'team.channel.send_files': () => ({ message_id: MSG2 }),
    },
  });
  assert.equal(fileRows(r).length, 2);
  assert.equal(chips(r).length, 1);
  chips(r)[0].click();
  await settle();
  assert.equal(r.ops()[0].params.message_id, MSG1);
  assert.equal(chips(r)[0].textContent, `${UP} 2`);
  r.pick([r.file('one.pdf')]);
  r.type('in the thread');
  await r.send();
  assert.deepEqual(r.ops().at(-1).params, {
    team_id: TEAM, channel_id: CHAN_TEAM, text: 'in the thread', asset_ids: ['rasset_1'], thread_root_id: MSG1,
  });

  const project = await thread({
    kind: 'project', room_kind: 'project', team_id: TEAM, project_id: PROJECT, session_id: SESSION, root_id: 'm1', name: 'Plan', can_write: true, root: { author: 'Ana', text: 'root' },
  });
  assert.equal(project.q('[data-action="add-files"]'), null);
  project.hold(project.q('[data-role="msg"]'));
  assert.equal(project.sheet(), null);
});

// ---- the guided answer ----

const approvalRoom = (row, handlers = {}, full = false) => room(PROJECT_ROOM, {
  full, handlers: { 'team.project.conversation.snapshot': () => snapshot({ approvals: [row] }), ...handlers },
});
const whyButton = (r) => r.q('[data-action="deny-guided"]');
const guidance = (r) => r.sheet().querySelector('textarea');

test('Deny and say why sends the ids Deny sends, with the words, once', async () => {
  const gate = deferred();
  const r = await approvalRoom(APPROVAL, { 'team.project.approval.resolve': () => gate.promise });
  assert.equal(whyButton(r).parentElement, r.q('[data-action="deny"]').parentElement);
  assert.equal(whyButton(r).textContent, 'Deny and say why');
  whyButton(r).click();
  assert.equal(guidance(r).getAttribute('maxlength'), '800');
  assert.equal(guidance(r).getAttribute('aria-label'), 'What should Jenny do instead?');
  const send = r.sheet().querySelector('[data-action="send-guidance"]');
  send.click();
  assert.deepEqual(r.ops(), [], 'no words, nothing sent');
  r.type('  use the other file  ', guidance(r));
  send.click();
  send.click();
  await settle();
  assert.deepEqual(r.ops().map((call) => [call.operation, call.params]), [['team.project.approval.resolve', {
    team_id: TEAM, session_id: SESSION, stream_id: 'stream_1', approval_id: 'appr_1', decision_revision: 'drev_1', decision: 'deny_guided',
    display_digest: 'c'.repeat(64), guidance: 'use the other file',
  }]]);
  gate.resolve({ resolved: true });
  await settle();
  assert.equal(r.sheet(), null);
});

test('a refused or stale guided answer keeps the sheet and the words, and a stale one reads again', async () => {
  let reason = 'team_unavailable';
  const r = await approvalRoom(APPROVAL, { 'team.project.approval.resolve': () => { throw refusal(reason); } });
  whyButton(r).click();
  r.type('not that', guidance(r));
  r.sheet().querySelector('[data-action="send-guidance"]').click();
  await settle();
  assert.equal(r.sheet().querySelector('[role="status"]').textContent, 'Your PC cannot reach the team right now.');
  assert.equal(guidance(r).value, 'not that');
  const reads = () => r.calls.filter((call) => call.operation === 'team.project.conversation.snapshot').length;
  const before = reads();
  reason = 'stale_approval';
  r.sheet().querySelector('[data-action="send-guidance"]').click();
  await settle();
  assert.match(r.sheet().querySelector('[role="status"]').textContent, /answered/i);
  assert.equal(guidance(r).value, 'not that');
  assert.equal(reads(), before + 1);
  r.view.unmount();
  assert.equal(r.sheet(), null);
});

test('a row nobody here may answer has no guided answer either', async () => {
  const r = await approvalRoom({ ...APPROVAL, can_answer: false });
  assert.equal(whyButton(r), null);
});

// ---- edited, and whose PC ran a reply ----

test('a project chat says which messages were edited and whose PC ran a reply, with a hostile name as text', async () => {
  const messages = [
    msg('u1', 'user', 'ask', { author_name: 'Ana', edited: true }),
    msg('a1', 'assistant', 'one', { ran_on: { name: 'Ana', mine: true } }),
    msg('a2', 'assistant', 'two', { ran_on: { name: '<img src=x>', mine: false } }),
    msg('a3', 'assistant', 'three', { ran_on: { name: '', mine: false } }),
    msg('a4', 'assistant', 'old'),
    msg('u2', 'user', '', { author_name: 'Ana', kind: 'team_message', deleted: true, edited: true }),
  ];
  const r = await room(PROJECT_ROOM, { handlers: { 'team.project.conversation.snapshot': () => snapshot({ messages }) } });
  const drawn = r.all('[data-role="msg"]');
  assert.deepEqual(drawn.map((node) => node.querySelector('[data-role="edited"]')?.textContent || ''), ['edited', '', '', '', '', '']);
  assert.deepEqual(drawn.map((node) => node.querySelector('[data-role="ran-on"]')?.textContent || ''),
    ['', 'Ran on your PC', 'Ran on <img src=x>’s PC', 'Ran on a teammate’s PC', '', '']);
  assert.equal(r.host.querySelector('img'), null);
});

test('a project side thread marks edited replies and keeps the root message’s facts', async () => {
  const handlers = { 'team.project.thread.read': () => ({ thread: { replies: [{ reply_id: 'thr_1', author_name: 'Bob', text: 'side', edited: true }] } }) };
  const r = await thread({
    ...THREAD, kind: 'project', project_id: PROJECT, session_id: SESSION, root: { author: 'Ana', text: 'root', ran_on: { name: 'Ana', mine: false } },
  }, { handlers });
  const drawn = r.all('[data-role="msg"]');
  assert.deepEqual(drawn.map((node) => Boolean(node.querySelector('[data-role="edited"]'))), [false, true]);
  assert.equal(drawn[0].querySelector('[data-role="ran-on"]').textContent, 'Ran on Ana’s PC');
});
