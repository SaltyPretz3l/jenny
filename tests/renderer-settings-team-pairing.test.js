'use strict';
// new-test-file: a new surface (renderer/shell/renderer-settings-team-pairing.js: the pairing row, code block, picture and join box).

// Settings > Team, joining by a code or a picture (row 218): the owner's two invite rows, the code with its pattern and
// countdown, the invite as a picture, the join box that says what it recognised, and the key sentences on both sides.
// Through the real page, store and inventory modules over a stubbed bridge.

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  TEAM, OTHER, MAYA, ROSTER, NONE, PAIR_ID, PAIR_CODE, PAIR_PATTERN, CODE, snapshot, memberTeam, hostState, device, pairing, flush, micro, harness,
} = require('./helpers/team-settings-harness');

const text = (el) => (el ? el.textContent.replace(/\s+/g, ' ').trim() : '');
const mqa = (h, s) => (h.modal() ? [...h.modal().querySelectorAll(s)] : []);
const RUNNING = (over = {}) => hostState({ key: 'ok', direct_port: 59230, internet: null, ...over });
const owner = (t, host = RUNNING(), answers = {}) => {
  const h = harness({ host, teams: [snapshot()], answers });
  t.after(h.restore);
  return h;
};
const joiner = (t, answers = {}) => {
  const h = harness({ host: NONE, teams: [], answers });
  t.after(h.restore);
  return h;
};
const pushHost = async (h, host) => { h.listeners.host(host); await flush(); };
const T0 = 1_000_000_000_000;
const DIGITS = '482 190 357 716 042';

// The QR module and the loader that brings it, as stubs; `loads` counts the loader's calls for it.
function installQr(t, { fail = false, read = null } = {}) {
  const seen = { loads: 0, ensure: 0, draw: [], png: 0 };
  const bytes = new Uint8Array([137, 80, 78, 71]);
  seen.blob = { type: 'image/png', arrayBuffer: async () => bytes.buffer };
  const qr = {
    ensure: async () => { seen.ensure += 1; return true; },
    drawInvite: (invite, options) => { seen.draw.push(invite); return { svg: `<svg class="team-qr__svg" role="img" aria-label="${options.label}"><rect width="3" height="3"/></svg>`, styled: true }; },
    toPngBlob: async () => { seen.png += 1; return seen.blob; },
    readPicture: async () => read,
  };
  const had = globalThis.scriptLoaderUtils;
  delete globalThis.jennyTeamQr;
  globalThis.scriptLoaderUtils = { ensureScript: ({ src, isReady }) => {
    if (src === 'renderer/team/renderer-team-qr.js') seen.loads += 1;
    if (fail) return Promise.resolve(false);
    globalThis.jennyTeamQr = qr;
    return Promise.resolve(isReady());
  } };
  t.after(() => { delete globalThis.jennyTeamQr; if (had === undefined) delete globalThis.scriptLoaderUtils; else globalThis.scriptLoaderUtils = had; });
  return seen;
}

// A page event carrying files, as a drop or a paste does.
function fileEvent(h, type, file, target) {
  const event = new h.window.Event(type, { bubbles: true, cancelable: true });
  const transfer = { files: [file], types: ['Files'] };
  Object.defineProperty(event, type === 'paste' ? 'clipboardData' : 'dataTransfer', { value: transfer });
  target.dispatchEvent(event);
  return event;
}
const PNG = { type: 'image/png', size: 100, name: 'invite.png' };
const INVITE = 'jteam2_' + 'Q'.repeat(60);

// ------------------------------------------------------------------ the owner

test('Show a code shows five groups of three', async (t) => {
  const h = owner(t);
  await flush();
  h.click('[data-team-action="pair-open"]');
  await flush();
  assert.deepEqual(h.sent('hostPairOpen')[0].payload, { role: 'member' });
  assert.equal(h.q('.team-pair'), null);
  assert.deepEqual(mqa(h, '.team-pair__code span').map((span) => span.textContent), ['482', '190', '357', '716', '042']);
  assert.equal(h.modal('.team-pair__code').getAttribute('aria-label'), 'Pairing code');
});

test('the invite group: Role first and alone, then Someone on this network, then Someone elsewhere with the expiry and Create invite', async (t) => {
  const h = owner(t);
  await flush();
  const group = h.q('[data-team-group="invite"]');
  assert.equal(text(group.querySelector('.settings-group-copy')), 'Each way lets one person ask to join. Nobody gets in until you admit them.');
  const first = group.querySelector('.team-set-inline');
  assert.ok(first.querySelector('[data-inv-segmented="teamInviteRole"]'));
  assert.equal(first.querySelector('.btn'), null, 'nothing else beside Role');
  assert.deepEqual([...group.querySelectorAll('.settings-field-title')].map(text), ['Someone on this network', 'Someone elsewhere']);
  const [pair, elsewhere] = [...group.querySelectorAll('.settings-field--row')];
  assert.equal(text(pair.querySelector('.settings-field-help')), 'Read them a code. It works once, for ten minutes.');
  assert.equal(text(pair.querySelector('[data-team-action="pair-open"]')), 'Show a code');
  assert.equal(pair.querySelector('[data-team-action="pair-open"]').disabled, false);
  assert.equal(text(elsewhere.querySelector('.settings-field-help')), 'Send an invite as text or as a picture. Invites work on this network only. To invite someone elsewhere, turn on internet joining under Network.');
  assert.ok(elsewhere.querySelector('#teamInviteExpiry') && elsewhere.querySelector('[data-team-action="invite-create"]'));
});

test('the open code: the pattern from the answer, the network line, Cancel in place of Show a code, the role it was asked for', async (t) => {
  const h = owner(t);
  await flush();
  h.click('[data-inv-segmented="teamInviteRole"] [data-value="read_only"]');
  h.click('[data-team-action="pair-open"]');
  await flush();
  assert.deepEqual(h.sent('hostPairOpen')[0].payload, { role: 'read_only' });
  const cells = mqa(h, '.team-pair__pattern i');
  assert.equal(cells.length, 16);
  assert.equal(h.modal('.team-pair__pattern').getAttribute('aria-hidden'), 'true');
  assert.deepEqual(cells.map((cell) => cell.getAttribute('style')), PAIR_PATTERN.map((v) => `animation-delay:-${(v * 0.22).toFixed(2)}s;--pair-hue:${v % 4}`));
  assert.match(text(h.modal('.team-pair__main')), /This code is for the network at 192.168.1.20./);
  assert.match(text(h.modal('.team-pair__note')), /^Read these digits to them\. They type them under “Join a team”\. \d+:\d\d left$/);
  assert.equal(h.q('[data-team-action="pair-open"]'), null);
  assert.equal(text(h.q('[data-team-action="pair-show"]')), 'Show code');
  assert.equal(text(h.q('[data-team-action="pair-cancel"]')), 'Cancel');
  assert.deepEqual(mqa(h, '[data-step-modal-action]').map(text), ['Cancel pairing', 'Close']);
  assert.equal(h.modal('.team-pair__warn'), null, 'nobody was refused');
  h.modal('[data-step-modal-action="close"]').click();
  await flush();
  assert.equal(h.modal(), null, 'Close hides the modal');
  assert.equal(h.sent('hostPairCancel').length, 0, 'Close does not cancel the host pairing');
  assert.equal(h.window.document.activeElement, h.q('[data-team-action="pair-show"]'));
  h.click('[data-team-action="pair-show"]');
  await flush();
  assert.equal(mqa(h, '.team-pair__code span').length, 5, 'Show code reopens the modal');
});

test('the countdown ticks once a second from the expiry; its timer goes with the block and with a hidden page', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: T0 });
  const live = new Set();
  const [set, clear] = [globalThis.setInterval, globalThis.clearInterval];
  globalThis.setInterval = (fn, ms) => { const id = set(fn, ms); if (ms === 1000) live.add(id); return id; }; // not the store's own minute
  globalThis.clearInterval = (id) => { live.delete(id); clear(id); };
  t.after(() => { globalThis.setInterval = set; globalThis.clearInterval = clear; });
  const h = owner(t);
  await flush();
  h.click('[data-team-action="pair-open"]');
  await flush();
  assert.equal(text(h.modal('.team-pair__left')), '10:00 left');
  assert.equal(live.size, 1);
  t.mock.timers.tick(1000);
  assert.equal(text(h.modal('.team-pair__left')), '9:59 left');
  t.mock.timers.tick(59_000);
  assert.equal(text(h.modal('.team-pair__left')), '9:00 left');
  assert.equal(live.size, 1, 'one timer, not one for each redraw');
  Object.defineProperty(h.window.document, 'hidden', { value: true, configurable: true });
  t.mock.timers.tick(1000);
  assert.equal(live.size, 0, 'a hidden page stops it');
  Object.defineProperty(h.window.document, 'hidden', { value: false, configurable: true });
  h.window.document.dispatchEvent(new h.window.Event('visibilitychange'));
  assert.equal(live.size, 1, 'and it starts again when the page shows');
  t.mock.timers.tick(1000);
  assert.equal(text(h.modal('.team-pair__left')), '8:58 left', 'the hidden second counted');
  h.modal('[data-step-modal-action="pair-cancel"]').click();
  await flush();
  assert.equal(h.modal(), null);
  assert.equal(live.size, 0, 'the block went, the timer with it');
});

test('Cancel sends the pairing id, drops the code from the page and keeps it out of every log and store', async (t) => {
  const h = owner(t);
  await flush();
  h.click('[data-team-action="pair-open"]');
  await flush();
  assert.equal(h.container.innerHTML.includes('<span>716</span>'), false);
  assert.equal(h.modal().innerHTML.includes('<span>716</span>'), true);
  assert.equal(h.logged.some((line) => line.includes(PAIR_CODE)), false);
  assert.equal(h.stored.some((line) => line.includes(PAIR_CODE)), false);
  assert.equal(JSON.stringify(h.section._live).includes(PAIR_CODE), false);
  h.click('[data-team-action="pair-cancel"]');
  await flush();
  assert.deepEqual(h.sent('hostPairCancel')[0].payload, { pair_id: PAIR_ID });
  assert.equal(h.modal(), null);
  assert.equal(h.window.document.body.innerHTML.includes('<span>716</span>'), false);
  assert.equal(text(h.q('[data-team-action="pair-open"]')), 'Show a code');
  await pushHost(h, RUNNING({ pairing: pairing({ state: 'cancelled' }) }));
  assert.equal(h.q('[data-team-group="invite"] .team-set-note'), null, 'cancelled says nothing');
  assert.equal(h.modal(), null);
});

test('a page drawn while a pairing is open stays quiet until Show code, then asks the host once', async (t) => {
  const h = owner(t, RUNNING({ pairing: pairing() }));
  await flush();
  assert.equal(h.sent('hostPairOpen').length, 0);
  assert.equal(h.modal(), null, 'does not auto-open on page entry');
  assert.equal(text(h.q('[data-team-action="pair-show"]')), 'Show code');
  assert.equal(text(h.q('[data-team-action="pair-cancel"]')), 'Cancel');
  h.click('[data-team-action="pair-show"]');
  await flush();
  assert.deepEqual(h.sent('hostPairReveal').map((call) => call.payload), [{ pair_id: PAIR_ID }]);
  assert.deepEqual(mqa(h, '.team-pair__code span').map((span) => span.textContent), ['482', '190', '357', '716', '042']);
  assert.equal(mqa(h, '.team-pair__pattern i').length, 16);
  await pushHost(h, RUNNING({ pairing: pairing({ refused: 1 }) }));
  assert.equal(h.sent('hostPairReveal').length, 1, 'a push does not ask again');
});

test('the code leaves the page when its pairing leaves open, and the host stopping takes it too', async (t) => {
  let opened = 0;
  let status = RUNNING();
  const h = owner(t, RUNNING(), { hostStatus: () => ({ ok: true, host: status }), hostPairOpen: () => { opened += 1; return { ok: true, pairing: { ...pairing({ pair_id: 'pair_000000000000000' + opened }), code: PAIR_CODE, pattern: [...PAIR_PATTERN] } }; } });
  await flush();
  h.click('[data-team-action="pair-open"]');
  await flush();
  const first = 'pair_0000000000000001';
  await pushHost(h, RUNNING({ pairing: pairing({ pair_id: first, state: 'handed_over' }) }));
  assert.equal(mqa(h, '.team-pair__code span').length, 5, 'handed over: still shown');
  await pushHost(h, RUNNING({ pairing: pairing({ pair_id: first, state: 'used', expires_at: null }) }));
  assert.equal(h.modal(), null);
  assert.equal(h.window.document.body.innerHTML.includes('<span>716</span>'), false);
  h.click('[data-team-action="pair-open"]');
  await flush();
  assert.equal(mqa(h, '.team-pair__code span').length, 5);
  status = hostState({ state: 'stopped', pairing: null });
  await pushHost(h, status);
  assert.equal(h.modal(), null);
});

test('keys without the code: once, twice, then a number, with the warn dot; the code still shows', async (t) => {
  const h = owner(t);
  await flush();
  h.click('[data-team-action="pair-open"]');
  await flush();
  for (const [refused, words] of [[1, 'once'], [2, 'twice'], [3, '3 times']]) {
    await pushHost(h, RUNNING({ pairing: pairing({ refused }) }));
    const warn = h.modal('.team-pair__warn');
    assert.equal(text(warn), `A PC without the code tried to connect, ${words}. The code still works. If nobody near you is trying to join, press Cancel.`);
    assert.ok(warn.querySelector('.status-dot--warn'));
    assert.equal(mqa(h, '.team-pair__code span').length, 5);
  }
});

test('a used code and an expired one each say one line, and the row is at rest again', async (t) => {
  const h = owner(t);
  await flush();
  h.click('[data-team-action="pair-open"]');
  await flush();
  await pushHost(h, RUNNING({ pairing: pairing({ state: 'used', expires_at: null }) }));
  assert.equal(text(h.q('[data-team-group="invite"] .team-set-note')), 'The code was used. Admit them below when their key matches.');
  assert.equal(text(h.q('[data-team-action="pair-open"]')), 'Show a code');
  await pushHost(h, RUNNING({ pairing: pairing({ state: 'expired', expires_at: null }) }));
  assert.equal(text(h.q('[data-team-group="invite"] .team-set-note')), 'The code ran out. Show a new one if they still need it.');
  assert.equal(h.q('[data-team-action="pair-cancel"]'), null);
});

test('a code that cannot be shown says why in the group, each in its own words, and the row stays at rest', async (t) => {
  const cases = [
    ['team_pair_no_network', 'This PC is not on a local network a code can reach. Send an invite instead.'],
    ['team_pair_port_busy', 'Another program is using the pairing port (41701). Send an invite instead.'],
    ['team_pair_busy', 'A pairing is already in progress. Try again in a moment.'],
    ['team_pair_failed', 'Pairing did not start. Send an invite instead.'],
    ['team_host_not_running', 'The server is not running. Start it to show a code.'],
    ['team_invite_limit', 'There are eight unused invites. Revoke one first.'],
  ];
  let reason = '';
  const h = owner(t, RUNNING(), { hostPairOpen: () => ({ ok: false, error: { code: 'CMP-TEAM-0004', reason } }) });
  await flush();
  for (const [word, sentence] of cases) {
    reason = word;
    h.click('[data-team-action="pair-open"]');
    await flush();
    assert.equal(text(h.q('[data-team-group="invite"] .team-set-note')), sentence, word);
    assert.equal(h.q('.team-pair'), null);
    assert.equal(h.q('[data-team-action="pair-open"]').disabled, false);
  }
});

test('off the PC that runs the team the row is greyed with its reason, never hidden', async (t) => {
  const h = owner(t);
  await flush();
  const pairingModule = require('../renderer/shell/renderer-settings-team-pairing');
  const html = pairingModule.pairRows({ hosting: false, host: hostState(), forceLocal: false, isBusy: () => false }, { team_id: TEAM });
  const box = h.window.document.createElement('div');
  box.innerHTML = html;
  assert.equal(box.querySelector('[data-team-action="pair-open"]').disabled, true);
  assert.equal(text(box.querySelector('.settings-field-reason')).startsWith('Only on the PC that runs the team.'), true);
  assert.equal(box.querySelector('.team-pair'), null);
});

// ------------------------------------------------------------------- picture

test('Show as picture loads the module once; Hide closes it; the text invite stays; the picture comes from the module', async (t) => {
  const seen = installQr(t);
  const h = owner(t);
  await flush();
  h.click('[data-team-action="invite-create"]');
  await flush();
  assert.equal(seen.loads, 0, 'nothing loads before a picture is asked for');
  const toggle = () => h.modal('[data-team-action="pair-picture"]');
  assert.equal(text(toggle()), 'Show as picture');
  assert.equal(toggle().getAttribute('aria-expanded'), 'false');
  assert.deepEqual([...h.modal('.team-set-code').children].map((el) => el.tagName), ['CODE', 'BUTTON', 'BUTTON', 'P'], 'Copy, then the picture button');
  toggle().click();
  await flush();
  assert.equal(text(toggle()), 'Hide picture');
  assert.equal(toggle().getAttribute('aria-expanded'), 'true');
  assert.equal(h.modal('.team-qr svg.team-qr__svg').getAttribute('aria-label'), 'The invite as a QR code');
  assert.deepEqual(seen.draw, [CODE]);
  assert.equal(text(h.modal('.team-qr__note')), 'The same invite as a picture. Send it like a photo; they drop it on “Join a team”. A screenshot of it works too.');
  assert.deepEqual(mqa(h, '.team-qr [data-team-action]').map(text), ['Copy picture', 'Save picture…']);
  toggle().click();
  await flush();
  assert.equal(h.modal('.team-qr'), null);
  assert.equal(text(toggle()), 'Show as picture');
  toggle().click();
  await flush();
  assert.ok(h.modal('.team-qr'));
  assert.deepEqual([seen.loads, seen.ensure], [1, 1], 'the module and its libraries were asked for once');
  assert.equal(text(h.modal('.team-set-code code')), CODE);
});

test('Copy picture writes a PNG to the clipboard and says Copied; Save picture… hands the PNG to the save dialog as base64', async (t) => {
  const seen = installQr(t);
  const h = owner(t);
  const written = [];
  const saved = [];
  Object.defineProperty(h.window.navigator, 'clipboard', { configurable: true, value: { write: async (items) => { written.push(...items); } } });
  h.window.ClipboardItem = class { constructor(parts) { this.parts = parts; } };
  h.window.jennyShell.dialog = { saveFile: async (payload) => { saved.push(payload); return { canceled: false, path: 'C:/x/invite.png' }; } };
  await flush();
  h.click('[data-team-action="invite-create"]');
  await flush();
  h.modal('[data-team-action="pair-picture"]').click();
  await flush();
  h.modal('[data-team-action="pair-copy-picture"]').click();
  await flush();
  assert.equal(written.length, 1);
  assert.equal(written[0].parts['image/png'], seen.blob);
  assert.equal(text(h.modal('[data-team-action="pair-copy-picture"]')), 'Copied');
  h.modal('[data-team-action="pair-save-picture"]').click();
  await flush();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].encoding, 'base64');
  assert.equal(saved[0].content, Buffer.from([137, 80, 78, 71]).toString('base64'));
  assert.equal(saved[0].defaultName, 'jenny-team-invite.png');
  assert.deepEqual(saved[0].filters, [{ name: 'PNG image', extensions: ['png'] }]);
  assert.equal(seen.png, 1, 'one PNG for both');
});

test('a refused copy and a refused save each say so under the buttons; a module that cannot load leaves the text invite and says so', async (t) => {
  installQr(t);
  const h = owner(t);
  h.window.jennyShell.dialog = { saveFile: async () => { throw new Error('no'); } };
  await flush();
  h.click('[data-team-action="invite-create"]');
  await flush();
  h.modal('[data-team-action="pair-picture"]').click();
  await flush();
  h.modal('[data-team-action="pair-copy-picture"]').click();
  await flush();
  assert.equal(text(h.modal('.team-qr .team-set-note')), 'The picture could not be copied.');
  h.modal('[data-team-action="pair-save-picture"]').click();
  await flush();
  assert.equal(text(h.modal('.team-qr .team-set-note')), 'The picture could not be saved.');
});

test('where the picture module cannot load, the button gives way to a sentence and the invite is still there', async (t) => {
  installQr(t, { fail: true });
  const h = owner(t);
  await flush();
  h.click('[data-team-action="invite-create"]');
  await flush();
  h.modal('[data-team-action="pair-picture"]').click();
  await flush();
  assert.equal(h.modal('[data-team-action="pair-picture"]'), null);
  assert.equal(text(h.modal('.team-set-code .team-set-person__fact')), 'The picture could not be made.');
  assert.equal(h.modal('.team-qr'), null);
  assert.equal(text(h.modal('.team-set-code code')), CODE);
  assert.ok(h.modal('[data-team-action="copy-code"]'));
});

// ------------------------------------------------------------------- join box

test('the join box: one field and a picture button, the copy, and the digits grouped in threes as they are typed (at most fifteen)', async (t) => {
  const h = joiner(t);
  await flush();
  assert.equal(text(h.q('[data-team-group="join"] .settings-group-copy')), 'Type the code someone read to you, paste an invite, or drop a picture of one. The team owner reviews your request.');
  const field = h.q('#teamInviteCode');
  assert.equal(field.getAttribute('placeholder'), 'Code or invite');
  assert.equal(field.getAttribute('aria-label'), 'Code or invite');
  assert.equal(text(h.q('[data-team-action="join-picture"]')), 'Use a picture…');
  h.type('#teamInviteCode', '4821903');
  assert.equal(field.value, '482 190 3');
  h.type('#teamInviteCode', '482-190-357 716042999');
  assert.equal(field.value, DIGITS);
  h.type('#teamInviteCode', 'jteam1_ABC');
  assert.equal(field.value, 'jteam1_ABC', 'an invite is left as it is');
});

test('under the box: an invite, a code, how many digits are missing', async (t) => {
  const h = joiner(t);
  await flush();
  const seen = () => text(h.q('.team-join__seen'));
  assert.equal(seen(), '');
  h.type('#teamInviteCode', INVITE);
  assert.equal(seen(), 'Invite. Jenny asks that team to let you in.');
  h.type('#teamInviteCode', '48219');
  assert.equal(seen(), '10 more digits.');
  h.type('#teamInviteCode', '48219035771604');
  assert.equal(seen(), '1 more digit.');
  assert.equal(h.q('.team-join__seen').getAttribute('role'), null);
  assert.equal(h.q('.team-join__seen [role="status"]').tagName, 'P');
  h.type('#teamInviteCode', PAIR_CODE);
  assert.equal(seen(), 'Pairing code. Jenny looks for the team on this network.');
  assert.equal(h.sent('pairPreview').length, 0, 'nothing is asked before the code has rested');
});

test('a full code asks for its pattern once it has rested 300 ms, never sooner and never for less than fifteen digits', async (t) => {
  const h = joiner(t);
  await flush();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  h.type('#teamInviteCode', '48219035771604');
  t.mock.timers.tick(1000);
  await micro();
  assert.equal(h.sent('pairPreview').length, 0);
  h.type('#teamInviteCode', PAIR_CODE);
  t.mock.timers.tick(299);
  await micro();
  assert.equal(h.sent('pairPreview').length, 0);
  h.type('#teamInviteCode', PAIR_CODE + '0');
  t.mock.timers.tick(299);
  assert.equal(h.sent('pairPreview').length, 0, 'typing again restarts the wait');
  t.mock.timers.tick(1);
  await micro();
  assert.deepEqual(h.sent('pairPreview').map((call) => call.payload), [{ code: PAIR_CODE }]);
  await micro();
  assert.equal(h.qa('.team-join__seen .team-pair__pattern i').length, 16);
  assert.equal(text(h.q('.team-join__seen')), 'Pairing code. Jenny looks for the team on this network.');
});

test('a preview that fails shows its reason in place of the line and draws no pattern', async (t) => {
  const h = joiner(t, { pairPreview: { ok: false, error: { code: 'CMP-TEAM-0004', reason: 'team_pair_no_network' } } });
  await flush();
  h.type('#teamInviteCode', PAIR_CODE);
  await new Promise((resolve) => setTimeout(resolve, 340));
  await flush();
  assert.equal(h.sent('pairPreview').length, 1);
  assert.equal(text(h.q('.team-join__seen')), 'This PC is not on a local network a code can reach. Ask for an invite instead.');
  assert.equal(h.q('.team-join__seen .team-pair__pattern'), null);
});

test('Join sends the code as digits only, or the invite as typed, with the names, and nothing else', async (t) => {
  const h = joiner(t, { join: { ok: true, team: snapshot({ team_id: OTHER, state: 'pending', role: 'member' }) } });
  await flush();
  h.type('#teamYourName', 'Olive');
  h.type('#teamPcName', 'Desk');
  h.type('#teamInviteCode', DIGITS);
  h.click('[data-team-action="join"]');
  await flush();
  assert.deepEqual(h.sent('join')[0].payload, { code: PAIR_CODE, display_name: 'Olive', label: 'Desk' });
  h.type('#teamInviteCode', `  ${INVITE}  `);
  h.click('[data-team-action="join"]');
  await flush();
  assert.deepEqual(h.sent('join')[1].payload, { invite: INVITE, display_name: 'Olive', label: 'Desk' });
  assert.equal(h.stored.some((line) => line.includes(PAIR_CODE)), false);
  assert.equal(h.logged.some((line) => line.includes(PAIR_CODE)), false);
});

test('a code of fewer than fifteen digits is not sent; the answer to a bad one says which digits to check', async (t) => {
  const h = joiner(t);
  await flush();
  h.type('#teamYourName', 'Olive');
  h.type('#teamPcName', 'Desk');
  h.type('#teamInviteCode', '482190');
  h.click('[data-team-action="join"]');
  await flush();
  assert.equal(h.sent('join').length, 0);
  assert.equal(text(h.q('[data-team-group="join"] .team-set-note')), 'One of the digits is wrong. Check the code with them.');
});

test('each pairing reason has its own words on the join box', async (t) => {
  const cases = [
    ['team_pair_code_invalid', 'One of the digits is wrong. Check the code with them.'],
    ['team_pair_no_network', 'This PC is not on a local network a code can reach. Ask for an invite instead.'],
    ['team_pair_not_found', 'Jenny found no team for that code on this network. Check the digits, or ask for an invite instead.'],
    ['team_pair_used', 'That code was already used. Ask them for a new one.'],
    ['team_pair_failed', 'Pairing did not work. Ask for an invite instead.'],
  ];
  let reason = '';
  const h = joiner(t, { join: () => ({ ok: false, error: { code: 'CMP-TEAM-0004', reason } }) });
  await flush();
  h.type('#teamYourName', 'Olive');
  h.type('#teamPcName', 'Desk');
  h.type('#teamInviteCode', PAIR_CODE);
  for (const [word, sentence] of cases) {
    reason = word;
    h.click('[data-team-action="join"]');
    await flush();
    assert.equal(text(h.q('[data-team-group="join"] .team-set-note')), sentence, word);
  }
});

test('a picture dropped, pasted or chosen puts its invite in the box and the line says where it came from', async (t) => {
  installQr(t, { read: { ok: true, text: INVITE } });
  const h = joiner(t);
  await flush();
  const group = () => h.q('[data-team-group="join"]');
  const filled = async (go) => {
    h.type('#teamInviteCode', '');
    await flush();
    await go();
    await flush();
    assert.equal(h.q('#teamInviteCode').value, INVITE);
    assert.equal(text(h.q('.team-join__seen')), 'Invite found in the picture. Jenny asks that team to let you in.');
  };
  await filled(() => { assert.equal(fileEvent(h, 'drop', PNG, group()).defaultPrevented, true); });
  await filled(() => fileEvent(h, 'paste', PNG, h.q('#teamInviteCode')));
  await filled(() => {
    h.window.HTMLInputElement.prototype.click = function chosen() {
      if (this.type !== 'file') return;
      assert.equal(this.accept, 'image/*');
      Object.defineProperty(this, 'files', { value: [PNG] });
      this.dispatchEvent(new h.window.Event('change'));
    };
    h.click('[data-team-action="join-picture"]');
  });
  h.type('#teamYourName', 'Olive');
  h.type('#teamPcName', 'Desk');
  h.click('[data-team-action="join"]');
  await flush();
  assert.equal(h.sent('join')[0].payload.invite, INVITE);
});

test('a picture that cannot be read says why, in its own words, and leaves the box as it was; typing clears the line', async (t) => {
  const reads = {
    too_large: 'That picture is too large.',
    not_image: 'That file is not a picture Jenny can read.',
    no_code: 'No code found in that picture.',
    not_invite: 'That picture holds a code, but not a team invite.',
  };
  for (const [reason, sentence] of Object.entries(reads)) {
    installQr(t, { read: { ok: false, reason } });
    const h = joiner(t);
    await flush();
    h.type('#teamInviteCode', '482');
    fileEvent(h, 'drop', PNG, h.q('[data-team-group="join"]'));
    await flush();
    assert.equal(text(h.q('.team-join__seen')), sentence, reason);
    assert.equal(h.q('#teamInviteCode').value, '482');
    h.type('#teamInviteCode', '4821');
    assert.equal(text(h.q('.team-join__seen')), '11 more digits.');
    h.restore();
  }
});

// ------------------------------------------------------------------ key check

test('the joiner is told to read the key to the owner, the key in bold', async (t) => {
  const h = harness({ host: NONE, teams: [memberTeam({ state: 'pending', member_state: 'pending', device_fingerprint: '7f3a91c205' })] });
  t.after(h.restore);
  await flush();
  const hint = h.q('[data-team-joined] .team-set-person__hint');
  assert.equal(hint.innerHTML, 'Read this key to the owner: <b class="team-key">7F3A 91C2 05</b>. They let you in only if it matches what they see.');
});

test('the admit card names the person, the label and the key in bold, and says what to ask; a name with markup stays text', async (t) => {
  const maya = { ...ROSTER[2], display_name: '<b>Maya</b> & co', devices: [device('device_maya', '<i>laptop</i>', { member_id: MAYA })] };
  const h = owner(t, RUNNING(), { members: { ok: true, team: { team_id: TEAM, name: 'Studio' }, members: [ROSTER[0], maya] } });
  await flush();
  const row = h.q('[data-team-people] .team-set-person');
  assert.equal(row.querySelector('.team-set-person__fact').innerHTML, 'wants to join as Member · &lt;i&gt;laptop&lt;/i&gt; · <b class="team-key">key 7F3A 91C2 05</b>');
  assert.equal(text(row.querySelector('.team-set-person__hint')), 'Ask <b>Maya</b> & co to read you the key on their screen. Admit only if it is 7F3A 91C2 05.');
  assert.deepEqual([...row.querySelectorAll('b, i')].map((el) => el.className), ['team-key'], 'no markup came from the data');
});

test('the activity log words the three pairing entries', async (t) => {
  const entries = [{ seq: 1, at: Date.UTC(2026, 11, 6), kind: 'pair_opened', actor_member_id: 'member_me' }, { seq: 2, at: Date.UTC(2026, 11, 6), kind: 'pair_used', actor_member_id: 'member_me' },
    { seq: 3, at: Date.UTC(2026, 11, 6), kind: 'pair_refused', actor_member_id: 'member_me' }];
  const h = owner(t, RUNNING(), { auditRead: { ok: true, entries, next_cursor: null } });
  await flush();
  h.click('[data-team-action="activity-all"]');
  await flush();
  assert.deepEqual(h.qa('[data-team-activity] li').map((li) => li.textContent.replace(/^.*?(You|A pairing|PCs)/, '$1')),
    ['You showed a pairing code.', 'A pairing code was used to ask to join.', 'PCs without the code tried to connect during a pairing.']);
});

test('an answer without a usable code draws no code block', async (t) => {
  const h = owner(t, RUNNING(), { hostPairOpen: { ok: true, pairing: { ...pairing(), code: null, pattern: null } } });
  await flush();
  h.click('[data-team-action="pair-open"]');
  await flush();
  assert.equal(h.q('.team-pair'), null);
  assert.equal(h.modal(), null);
});
