'use strict';

// Settings > Remote Control (row 229): the page the view draws from a state snapshot, as a person reads it. Wording,
// tones and disabled states for every phase, error word, reach row, phone row and away row, plus the failure words.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const dom = new JSDOM('<!doctype html><body></body>');
globalThis.inventory = {
  settingsField: require('../../renderer/inventory/settings-field'),
  selectField: require('../../renderer/inventory/select-field'),
  actionButton: require('../../renderer/inventory/action-button'),
  segmentedControl: require('../../renderer/inventory/segmented-control'),
  toggleSwitch: require('../../renderer/inventory/toggle-switch').toggleSwitch,
};
globalThis.inventoryTextField = require('../../renderer/inventory/text-field');
const view = require('../../renderer/shell/renderer-settings-remote-view');
const words = require('../../renderer/shell/renderer-settings-remote-strings');

const NOW = new Date(2026, 11, 9, 20, 0, 0).getTime(); // a local evening: a phone seen 23 hours earlier was seen yesterday in any zone
const TS_ORIGIN = 'https://desk.tail1a2b.ts.net';
const LAN_ORIGIN = 'http://192.168.1.24:47820';
const SERVE = 'tailscale serve --bg http://127.0.0.1:47820';
const DEV_A = 'rdev_AAAAAAAAAAAAAAAAAAAA';
const DEV_B = 'rdev_BBBBBBBBBBBBBBBBBBBB';

const settings = (over = {}) => ({ enabled: true, port: 47820, allow_lan: false, lan_interface: null, custom_https_origin: '',
  keep_in_tray: false, push_enabled: false, webhook_enabled: false, webhook_url: '', files_enabled: true, ...over });
const tailscale = (over = {}) => ({ installed: true, running: true, dns_name: 'desk.tail1a2b.ts.net',
  serve: { active: true, https_origin: TS_ORIGIN }, funnel: false, command: SERVE, reason: '', ...over });
const snap = (over = {}) => ({ loaded: true, phase: 'running', enabled: true, force_local: false, error_reason: '', settings: settings(),
  has_webhook_token: false, port: 47820, origins: [{ origin: TS_ORIGIN, transport: 'loopback_https', kind: 'tailscale' }],
  lan: { allowed: false, address: null, reason: '' }, tailscale: tailscale(), secure_store_ready: true, devices: [], device_limit: 5,
  pairing: { open: false }, tray: { active: false, reason: '' }, ...over });
const OFF = { loaded: true, phase: 'off', enabled: false, force_local: false, error_reason: '', settings: settings({ enabled: false }),
  origins: [], devices: [], tailscale: null, lan: { allowed: false, address: null, reason: '' }, tray: { active: false, reason: '' } };
const phone = (id, label, over = {}) => ({ device_id: id, label, created_at: NOW - 86_400_000 * 9, last_seen_at: NOW - 3_600_000,
  push: false, connected: false, sessions: [{ origin: TS_ORIGIN, transport: 'loopback_https', last_seen_at: NOW - 3_600_000 }], ...over });

function draw(snapshot, live = {}, off = '') {
  const root = dom.window.document.createElement('div');
  root.innerHTML = view.page(view.vm(snapshot, live, off, NOW));
  return root;
}
// Words as read: the page puts no spaces between its inline pieces (layout does), so one is put between elements here.
const text = (root) => { const copy = root.cloneNode(true); copy.innerHTML = copy.innerHTML.replace(/></g, '> <'); return copy.textContent.replace(/\s+/g, ' ').trim(); };
const status = (root) => ({
  state: root.querySelector('.settings-page-status').getAttribute('data-state'),
  value: root.querySelector('.settings-page-status-value').textContent,
  note: root.querySelector('.settings-page-status-note').textContent,
});
const field = (root, id) => root.querySelector('[data-settings-field="' + id + '"]');
const action = (root, name, id) => root.querySelector('[data-remote-action="' + name + '"]' + (id ? '[data-device-id="' + id + '"]' : ''));
const toggle = (root, id) => root.querySelector('[data-inv-toggle="' + id + '"]');
const fieldText = (root, id) => text(field(root, id));

test('the page opens with its heading, the intro line and a status line that is a status region', () => {
  const root = draw(snap());
  assert.equal(root.querySelector('h3').textContent, 'Remote Control');
  assert.match(text(root.querySelector('.settings-copy')), /^Only phones you add here can connect\./);
  assert.match(text(root.querySelector('.settings-copy')), /A phone with Full control can also change settings, set “always allow” rules and switch a chat to Auto\.$/);
  assert.equal(root.querySelector('.settings-page-status').getAttribute('role'), 'status');
});

const STATUS_ROWS = [
  ['off', OFF, 'idle', 'Off', 'Nothing is listening. Your phone cannot reach this PC.'],
  ['starting', snap({ phase: 'starting', origins: [] }), 'idle', 'Starting…', ''],
  ['running on Tailscale', snap({ devices: [phone(DEV_A, 'Pixel 9 · Chrome', { connected: true })] }), 'ready', 'Running on Tailscale', '1 of 5 phones paired, 1 connected now'],
  ['running on home Wi-Fi', snap({ origins: [{ origin: LAN_ORIGIN, transport: 'lan_http', kind: 'lan' }] }), 'ready', 'Running on home Wi-Fi', '0 of 5 phones paired, 0 connected now'],
  ['running on both', snap({ origins: [{ origin: TS_ORIGIN, transport: 'loopback_https', kind: 'tailscale' }, { origin: LAN_ORIGIN, transport: 'lan_http', kind: 'lan' }] }), 'ready', 'Running on Tailscale and home Wi-Fi', '0 of 5 phones paired, 0 connected now'],
  ['running on your own address', snap({ origins: [{ origin: 'https://jenny.example.home', transport: 'loopback_https', kind: 'custom' }] }), 'ready', 'Running on your own address', '0 of 5 phones paired, 0 connected now'],
  ['running with no origin', snap({ origins: [] }), 'blocked', 'On, but no phone can reach this PC yet', 'Tailscale is not set up and Wi-Fi is off. Choose one below.'],
  ['held', snap({ phase: 'held', force_local: true, origins: [] }), 'blocked', 'Paused by Force local', 'Nothing is listening. It starts again when Force local is turned off.'],
  ['error, port in use', snap({ phase: 'error', error_reason: 'port_in_use', origins: [] }), 'blocked', 'Could not start', 'Another program is using port 47820. Change the port under Advanced, or close that program.'],
  ['error, secure store', snap({ phase: 'error', error_reason: 'secure_store', origins: [] }), 'blocked', 'Could not start', 'This PC’s secure store is not available, so phones cannot be remembered.'],
  ['error, page not built', snap({ phase: 'error', error_reason: 'page_not_built', origins: [] }), 'blocked', 'Could not start', 'The phone page is missing from this build.'],
  ['error, anything else', snap({ phase: 'error', error_reason: 'bind_failed', origins: [] }), 'blocked', 'Could not start', 'Remote Control could not start.'],
];
for (const [label, snapshot, state, value, note] of STATUS_ROWS) {
  test(`status line: ${label}`, () => {
    const root = draw(snapshot);
    assert.deepEqual(status(root), { state, value, note });
    assert.equal(Boolean(action(root, 'retry')), snapshot.phase === 'error', 'Try again only after a failed start');
  });
}

test('the error state has a Try again button that is enabled', () => {
  const root = draw(snap({ phase: 'error', error_reason: 'port_in_use', origins: [] }));
  assert.equal(action(root, 'retry').textContent.trim(), 'Try again');
  assert.equal(action(root, 'retry').disabled, false);
});

test('a started page reports 2 of 5 phones and how many are connected now', () => {
  const root = draw(snap({ devices: [phone(DEV_A, 'A', { connected: true }), phone(DEV_B, 'B', { connected: true })] }));
  assert.equal(status(root).note, '2 of 5 phones paired, 2 connected now');
});

for (const [kind, reason] of [['flag', 'Remote Control is switched off by JENNY_ENABLE_REMOTE_CONTROL=0.'], ['bridge', 'Remote Control is not available in this window.']]) {
  test(`the ${kind} page says it is turned off, in grey, with every control disabled and the reason`, () => {
    const root = draw(null, {}, kind);
    assert.equal(status(root).state, 'idle');
    assert.equal(status(root).value, 'Turned off for this install');
    assert.ok(text(root).includes(reason), 'the reason is on the page');
    const controls = [...root.querySelectorAll('button, input, select')];
    assert.ok(controls.length >= 5, 'the controls are drawn, not hidden');
    assert.deepEqual(controls.filter((el) => !el.disabled).map((el) => el.outerHTML.slice(0, 80)), [], 'every control is disabled');
  });
}

test('master switch: enabled and on while running; disabled with the reason while held or under Force local', () => {
  const running = draw(snap());
  assert.equal(toggle(running, 'remoteMaster').disabled, false);
  assert.equal(toggle(running, 'remoteMaster').getAttribute('aria-checked'), 'true');
  assert.match(fieldText(running, 'remoteMasterRow'), /Use Jenny from your phone/);
  assert.match(fieldText(running, 'remoteMasterRow'), /Your chats stay on this PC\.$/);
  const held = draw(snap({ phase: 'held', force_local: true, origins: [] }));
  assert.equal(toggle(held, 'remoteMaster').disabled, true);
  assert.match(fieldText(held, 'remoteMasterRow'), /Your chats stay on this PC\. Off while Force local is on\.$/);
  const flagged = draw(snap({ phase: 'off', enabled: false, force_local: true, origins: [] }));
  assert.equal(toggle(flagged, 'remoteMaster').disabled, true, 'force_local alone holds the switch');
  const off = draw(OFF);
  assert.equal(toggle(off, 'remoteMaster').disabled, false);
  assert.equal(toggle(off, 'remoteMaster').getAttribute('aria-checked'), 'false');
});

test('a switch the person just flipped shows the new position while its call is out', () => {
  const root = draw(OFF, { pending: { enabled: true } });
  assert.equal(toggle(root, 'remoteMaster').getAttribute('aria-checked'), 'true');
});

const TS_ROWS = [
  ['off', OFF, 'Not checked while off', 'idle'],
  ['starting', snap({ phase: 'starting', tailscale: null, origins: [] }), 'Not checked yet', 'idle'],
  ['ready', snap(), 'Ready', 'ready'],
  ['not installed', snap({ tailscale: tailscale({ installed: false, running: false, serve: { active: false, https_origin: '' }, reason: 'not_installed' }), origins: [] }), 'Tailscale not found', 'blocked'],
  ['not signed in', snap({ tailscale: tailscale({ running: false, reason: 'not_running' }), origins: [] }), 'Tailscale is not signed in', 'blocked'],
  ['funnel', snap({ tailscale: tailscale({ funnel: true, reason: 'funnel_on' }), origins: [] }), 'Open to the internet', 'blocked'],
  ['serve not configured', snap({ tailscale: tailscale({ serve: { active: false, https_origin: '' }, reason: 'serve_not_configured' }), origins: [] }), 'One step left', 'blocked'],
];
for (const [label, snapshot, word, state] of TS_ROWS) {
  test(`Away from home: ${label} reads "${word}"`, () => {
    const root = draw(snapshot);
    const row = field(root, 'remoteReachTsRow');
    assert.match(text(row), /Away from home/);
    assert.match(text(row), /Works anywhere, over your own private Tailscale network\. Encrypted\./);
    const word_ = row.querySelector('.remote-set-state');
    assert.equal(word_.textContent, word);
    assert.equal(word_.getAttribute('data-state'), state);
  });
}

test('Away from home: the detail opens by itself when Tailscale is missing and holds the words and the way out', () => {
  const root = draw(snap({ tailscale: tailscale({ installed: false, running: false, reason: 'not_installed' }), origins: [] }));
  const detail = root.querySelector('[data-remote-detail="ts"]');
  assert.ok(detail, 'open by itself');
  assert.match(text(detail), /Jenny did not find Tailscale on this PC\. Install it from tailscale\.com and sign in, then press Check again\./);
  assert.equal(action(root, 'ts-check').textContent.trim(), 'Check again');
  assert.ok(detail.querySelector('#remoteCustomOrigin'), 'the own-address field is there too');
});

test('Away from home: the Funnel refusal is said in words with Check again', () => {
  const root = draw(snap({ tailscale: tailscale({ funnel: true, reason: 'funnel_on' }), origins: [] }));
  assert.match(text(root.querySelector('[data-remote-detail="ts"]')), /Tailscale Funnel is on for this address, so Jenny refuses it\. Turn Funnel off, then press Check again\./);
});

test('Away from home: ready keeps the detail closed until Set up is pressed, then shows the address and the command with Copy', () => {
  const closed = draw(snap());
  assert.equal(closed.querySelector('[data-remote-detail="ts"]'), null);
  assert.equal(action(closed, 'ts-setup').textContent.trim(), 'Set up');
  assert.equal(action(closed, 'ts-setup').getAttribute('aria-expanded'), 'false');
  const open = draw(snap(), { folds: { ts: true } });
  const detail = open.querySelector('[data-remote-detail="ts"]');
  assert.match(text(detail), new RegExp('Your phone opens ' + TS_ORIGIN.replace(/\./g, '\\.')));
  assert.match(text(detail), new RegExp('Run once on this PC, if you have not: ' + SERVE.replace(/\./g, '\\.')));
  assert.equal(detail.querySelectorAll('[data-remote-action="copy"]').length, 2);
  assert.equal(action(open, 'ts-setup').textContent.trim(), 'Hide');
});

test('Away from home: while off the Set up button is drawn but disabled, and nothing is probed', () => {
  const root = draw(OFF);
  assert.equal(action(root, 'ts-setup').disabled, true);
  assert.equal(root.querySelector('[data-remote-detail="ts"]'), null);
});

test('the own HTTPS address field shows the saved value, keeps what was typed, and says when the address is refused', () => {
  const saved = draw(snap({ settings: settings({ custom_https_origin: 'https://jenny.example.home' }) }), { folds: { ts: true } });
  assert.equal(saved.querySelector('#remoteCustomOrigin').value, 'https://jenny.example.home');
  const typed = draw(snap(), { folds: { ts: true }, drafts: { custom: 'ftp://nope' }, notes: { custom: words.notHttps() } });
  assert.equal(typed.querySelector('#remoteCustomOrigin').value, 'ftp://nope');
  assert.match(text(typed.querySelector('[data-remote-detail="ts"]')), /That is not an https address\./);
  assert.equal(action(typed, 'custom-save').textContent.trim(), 'Save');
});

test('Home Wi-Fi: off by default with its help; its switch is disabled with the reason while off or under Force local', () => {
  const on = draw(snap());
  assert.match(fieldText(on, 'remoteReachWifiRow'), /Home Wi-Fi Works only at home, on the same Wi-Fi\. No extra app needed\./);
  assert.equal(toggle(on, 'remoteWifi').getAttribute('aria-checked'), 'false');
  assert.equal(toggle(on, 'remoteWifi').disabled, false);
  assert.equal(on.querySelector('.remote-set-warn'), null, 'no warning while it is off');
  assert.match(fieldText(draw(OFF), 'remoteReachWifiRow'), /Turn on Remote Control first\./);
  assert.equal(toggle(draw(OFF), 'remoteWifi').disabled, true);
  const held = draw(snap({ phase: 'held', force_local: true, origins: [] }));
  assert.equal(toggle(held, 'remoteWifi').disabled, true);
  assert.match(fieldText(held, 'remoteReachWifiRow'), /Off while Force local is on\./);
});

test('Home Wi-Fi on: the warning, the network picker, the address with Copy and the firewall sentence', () => {
  const snapshot = snap({ settings: settings({ allow_lan: true }), lan: { allowed: true, address: '192.168.1.24', reason: '' },
    origins: [{ origin: LAN_ORIGIN, transport: 'lan_http', kind: 'lan' }] });
  const root = draw(snapshot, { lan: [{ name: 'Wi-Fi', address: '192.168.1.24', virtual: false, is_default: true }, { name: 'Ethernet', address: '192.168.1.30', virtual: false, is_default: false }] });
  assert.equal(toggle(root, 'remoteWifi').getAttribute('aria-checked'), 'true');
  assert.match(text(root.querySelector('.remote-set-warn')), /^Not encrypted\. Anyone on this Wi-Fi could read what passes between your phone and this PC\. Someone on this Wi-Fi who captures the session can prompt Jenny and approve commands on this PC\. Use it only on a network you trust\. Voice notes and phone alerts need Tailscale\.$/);
  const options = [...root.querySelectorAll('#remoteLanInterface option')].map((o) => [o.value, o.textContent]);
  assert.deepEqual(options, [['', 'Choose automatically'], ['192.168.1.24', 'Wi-Fi · 192.168.1.24'], ['192.168.1.30', 'Ethernet · 192.168.1.30']]);
  const detail = root.querySelector('[data-remote-detail="lan"]');
  assert.match(text(detail), new RegExp('Your phone opens ' + LAN_ORIGIN.replace(/\./g, '\\.')));
  assert.ok(detail.querySelector('[data-remote-action="copy"]'));
  assert.match(text(detail), /If the phone cannot connect, Windows Firewall may be blocking it\. Allow Jenny on private networks when Windows asks\./);
});

test('Home Wi-Fi on: the chosen network is selected, and a lan reason gets words', () => {
  const chosen = draw(snap({ settings: settings({ allow_lan: true, lan_interface: '192.168.1.30' }) }), { lan: [{ name: 'Ethernet', address: '192.168.1.30', virtual: false, is_default: false }] });
  assert.equal(chosen.querySelector('#remoteLanInterface').value, '192.168.1.30');
  for (const [reason, sentence] of [['no_adapter', /found no home network on this PC/], ['bind_failed', /could not use that network/], ['lan_interface_changed', /different network from the one you chose/]]) {
    const root = draw(snap({ settings: settings({ allow_lan: true }), origins: [], lan: { allowed: true, address: null, reason } }));
    assert.match(text(root.querySelector('[data-remote-detail="lan"]')), sentence);
  }
});

test('Home Wi-Fi on: while a network change is saving the picker shows the network the person picked', () => {
  const on = snap({ settings: settings({ allow_lan: true, lan_interface: null }) });
  const lan = [{ name: 'Wi-Fi', address: '192.168.1.24', virtual: false, is_default: true }, { name: 'Ethernet', address: '192.168.1.30', virtual: false, is_default: false }];
  const saving = draw(on, { lan, pending: { lan_interface: '192.168.1.30' }, busy: new Set(['lan']) }).querySelector('#remoteLanInterface');
  assert.equal(saving.value, '192.168.1.30');
  assert.equal(saving.disabled, true, 'still locked while the call is out');
  assert.equal(draw(on, { lan, pending: { lan_interface: null }, busy: new Set(['lan']) }).querySelector('#remoteLanInterface').value, '', 'a pick of Choose automatically shows as well');
  assert.equal(draw(on, { lan }).querySelector('#remoteLanInterface').value, '', 'with nothing pending the saved value shows');
});

test('Your phones: the count, the empty line, and a row per phone with its facts', () => {
  assert.match(text(draw(OFF).querySelector('[data-remote-group="phones"]')), /Your phones 0 of 5/);
  assert.match(text(draw(snap()).querySelector('[data-remote-group="phones"]')), /No phone is paired yet\./);
  const root = draw(snap({ devices: [
    phone(DEV_A, 'Pixel 9 · Chrome', { connected: true }),
    phone(DEV_B, 'iPad · Safari', { last_seen_at: NOW - 23 * 3_600_000, sessions: [{ origin: LAN_ORIGIN, transport: 'lan_http', last_seen_at: NOW - 23 * 3_600_000 }] }),
    phone('rdev_CCCCCCCCCCCCCCCCCCCC', 'Old phone', { created_at: NOW - 5000, last_seen_at: NOW - 5000, sessions: [] }),
  ] }));
  assert.match(text(root.querySelector('[data-remote-group="phones"]')), /Your phones 3 of 5/);
  const rows = [...root.querySelectorAll('.team-set-person')].map((li) => [li.querySelector('.team-set-person__name').textContent, li.querySelector('.team-set-person__fact').textContent]);
  assert.deepEqual(rows, [
    ['Pixel 9 · Chrome', 'Connected now · Tailscale'],
    ['iPad · Safari', 'Last seen yesterday, ' + new Date(NOW - 23 * 3_600_000).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) + ' · Home Wi-Fi'],
    ['Old phone', 'Never connected'],
  ]);
  assert.equal(root.querySelectorAll('[data-remote-action="device-remove"]').length, 3);
});

test('a phone label is untrusted: it is escaped and never becomes markup', () => {
  const root = draw(snap({ devices: [phone(DEV_A, '<img src=x onerror=alert(1)>"&')] }));
  assert.equal(root.querySelector('.team-set-person img'), null);
  assert.equal(root.querySelector('.team-set-person__name').textContent, '<img src=x onerror=alert(1)>"&');
});

test('a removed phone leaves its sentence in the list area', () => {
  const root = draw(snap({ devices: [phone(DEV_A, 'A')] }), { notes: { phones: words.removedHint() } });
  assert.match(text(root.querySelector('[data-remote-group="phones"]')), /Removed\. This phone is signed out now\./);
});

test('Add a phone: its four disabled reasons, in order of precedence', () => {
  const full = [DEV_A, DEV_B, 'rdev_CCCCCCCCCCCCCCCCCCCC', 'rdev_DDDDDDDDDDDDDDDDDDDD', 'rdev_EEEEEEEEEEEEEEEEEEEE'].map((id, i) => phone(id, 'P' + i));
  const ok = draw(snap());
  assert.equal(action(ok, 'pair-toggle').disabled, false);
  assert.equal(action(ok, 'pair-toggle').textContent.trim(), 'Add a phone');
  assert.match(fieldText(ok, 'remotePairRow'), /Shows a picture to scan\. It works once, for three minutes\./);
  const cases = [
    ['off', OFF, 'Turn on Remote Control first.'],
    ['off beats held', snap({ phase: 'off', enabled: false, force_local: true, origins: [] }), 'Turn on Remote Control first.'],
    ['held', snap({ phase: 'held', force_local: true, origins: [] }), 'Off while Force local is on.'],
    ['no origin', snap({ origins: [] }), 'Choose a way to reach this PC first.'],
    ['five phones', snap({ devices: full }), 'Five phones are paired, which is the most Jenny allows. Remove one to add another.'],
    ['held beats five phones', snap({ phase: 'held', force_local: true, origins: [], devices: full }), 'Off while Force local is on.'],
    ['no origin beats five phones', snap({ origins: [], devices: full }), 'Choose a way to reach this PC first.'],
  ];
  for (const [label, snapshot, reason] of cases) {
    const root = draw(snapshot);
    assert.equal(action(root, 'pair-toggle').disabled, true, label + ': disabled');
    assert.ok(fieldText(root, 'remotePairRow').includes(reason), label + ': ' + reason);
  }
});

test('while the pairing tray is open the button reads Cancel and stays enabled', () => {
  const root = draw(snap({ pairing: { open: true, origin: TS_ORIGIN, transport: 'loopback_https', expires_at: NOW + 60_000 } }), { tray: { html: '<div data-remote-tray></div>' } });
  assert.equal(action(root, 'pair-toggle').textContent.trim(), 'Cancel');
  assert.equal(action(root, 'pair-toggle').disabled, false);
  assert.ok(root.querySelector('[data-remote-tray]'), 'the tray sits in the page');
});

test('Add another way to connect: only on a phone that lacks a session for an address that exists', () => {
  const twoOrigins = [{ origin: TS_ORIGIN, transport: 'loopback_https', kind: 'tailscale' }, { origin: LAN_ORIGIN, transport: 'lan_http', kind: 'lan' }];
  const lacking = phone(DEV_A, 'Pixel');
  const both = phone(DEV_B, 'Tablet', { sessions: [{ origin: TS_ORIGIN, transport: 'loopback_https', last_seen_at: 1 }, { origin: LAN_ORIGIN, transport: 'lan_http', last_seen_at: 1 }] });
  const root = draw(snap({ origins: twoOrigins, devices: [lacking, both] }));
  assert.ok(action(root, 'pair-another', DEV_A), 'the phone with one address is offered another');
  assert.equal(action(root, 'pair-another', DEV_B), null, 'the phone with both is not');
  assert.equal(draw(snap({ devices: [lacking] })).querySelector('[data-remote-action="pair-another"]'), null, 'one address only: nothing to add');
  assert.equal(action(draw(snap({ origins: twoOrigins, phase: 'held', force_local: true, devices: [lacking] })), 'pair-another', DEV_A).disabled, true);
});

test('Remove every phone: a row with a danger button, asking in place before it acts', () => {
  const phones = [phone(DEV_A, 'A')];
  const asked = draw(snap({ devices: phones }));
  assert.match(fieldText(asked, 'remoteForgetRow'), /Remove every phone Signs every phone out at once\. Each one has to be added again\./);
  assert.equal(action(asked, 'forget-open').textContent.trim(), 'Remove all');
  assert.ok(action(asked, 'forget-open').className.includes('btn--danger'));
  assert.equal(action(asked, 'forget-confirm'), null);
  const confirm = draw(snap({ devices: phones }), { confirmAll: true });
  assert.match(text(confirm.querySelector('[data-remote-confirm]')), /Remove every phone\? Each one has to be added again\./);
  assert.equal(action(confirm, 'forget-confirm').textContent.trim(), 'Remove all');
  assert.equal(action(confirm, 'forget-cancel').textContent.trim(), 'Keep them');
  assert.equal(draw(snap()).querySelector('[data-settings-field="remoteForgetRow"]'), null, 'no phones: no row to remove them');
});

test('When you are away: the tray switch, greyed with its reason where there is no tray', () => {
  const row = (root) => fieldText(root, 'remoteTrayRow');
  const normal = draw(snap({ settings: settings({ keep_in_tray: true }), tray: { active: true, reason: '' } }));
  assert.match(row(normal), /Keep Jenny running when I close the window Closing the window hides Jenny beside the clock, so your phone still works\. Quit from that icon stops Jenny\./);
  assert.equal(toggle(normal, 'remoteTray').getAttribute('aria-checked'), 'true');
  assert.equal(toggle(normal, 'remoteTray').disabled, false);
  const none = draw(snap({ tray: { active: false, reason: 'unavailable' } }));
  assert.equal(toggle(none, 'remoteTray').disabled, true);
  assert.match(row(none), /Not available on this system\./);
});

test('When you are away: phones can open project files, on by default, greyed with the page reason while off', () => {
  const row = (root) => fieldText(root, 'remoteFilesRow');
  const on = draw(snap());
  assert.match(row(on), /Phones can open project files/);
  assert.match(row(on), /Paired phones can read files in a chat’s project\. A phone with Full control can also change them, use Git and open a terminal\. Private files such as passwords and keys stay closed in the file list\./);
  assert.equal(toggle(on, 'remoteFiles').getAttribute('aria-checked'), 'true');
  assert.equal(toggle(on, 'remoteFiles').disabled, false);
  assert.equal(toggle(draw(snap({ settings: settings({ files_enabled: false }) })), 'remoteFiles').getAttribute('aria-checked'), 'false');
  const off = draw(snap({ phase: 'off', enabled: false, settings: settings({ enabled: false }), origins: [] }));
  assert.equal(toggle(off, 'remoteFiles').disabled, true, 'greyed, never hidden');
  assert.match(row(off), /Turn on Remote Control first\./);
  const held = draw(snap({ phase: 'held', force_local: true, origins: [] }));
  assert.equal(toggle(held, 'remoteFiles').disabled, true);
  assert.match(row(held), /Off while Force local is on\./);
});

test('Alerts: the switch, the lines under it, and the Wi-Fi-only note', () => {
  const off = draw(snap());
  assert.match(fieldText(off, 'remoteAlertsRow'), /A short alert when Jenny is waiting on you or a reply is done\. It carries no message text, but it passes through your phone browser’s push service \(Apple, Google or Mozilla\)\./);
  assert.equal(off.querySelector('[data-remote-action="alert-test"]'), null);
  const on = draw(snap({ settings: settings({ push_enabled: true }) }), { notes: { alerts: 'Test alert sent to 1 phone.' } });
  assert.match(text(on.querySelector('[data-remote-group="away"]')), /Each phone turns alerts on for itself, on its Settings page\./);
  assert.equal(action(on, 'alert-test').textContent.trim(), 'Send a test alert');
  assert.match(text(on.querySelector('[data-remote-group="away"]')), /Test alert sent to 1 phone\./);
  const wifiOnly = draw(snap({ origins: [{ origin: LAN_ORIGIN, transport: 'lan_http', kind: 'lan' }] }));
  assert.match(fieldText(wifiOnly, 'remoteAlertsRow'), /Needs Tailscale\. Phones on home Wi-Fi only cannot get alerts\./);
  assert.equal(toggle(draw(OFF), 'remoteAlerts').disabled, true);
});

test('the test alert words: how many phones and the own service, or why nothing was sent', () => {
  assert.equal(words.testSent(1, false), 'Test alert sent to 1 phone.');
  assert.equal(words.testSent(3, true), 'Test alert sent to 3 phones. Your own service answered.');
  assert.equal(words.testSent(0, true), 'Your own service answered.');
  assert.match(words.testSent(0, false), /^No alert was sent\./);
});

test('the own-service fold: closed or open as the person left it; the token field never holds a saved token', () => {
  const closed = draw(snap());
  const fold = closed.querySelector('details[data-remote-fold="hook"]');
  assert.equal(fold.open, false);
  assert.equal(fold.querySelector('summary').textContent, 'Send alerts to your own service instead');
  assert.equal(draw(snap(), { folds: { hook: true } }).querySelector('details[data-remote-fold="hook"]').open, true);
  const none = draw(snap(), { folds: { hook: true } }).querySelector('#remoteWebhookToken');
  assert.equal(none.type, 'password');
  assert.equal(none.value, '');
  assert.equal(none.placeholder, 'Optional');
  assert.equal(draw(snap(), { folds: { hook: true } }).querySelector('[data-remote-action="hook-clear"]'), null, 'nothing to remove');
  const saved = draw(snap({ has_webhook_token: true, has_webhook_url: true, webhook_url_display: 'https://ntfy.example.home/…' }), { folds: { hook: true } });
  const token = saved.querySelector('#remoteWebhookToken');
  assert.equal(token.value, '', 'no saved value ever reaches the field');
  assert.equal(token.placeholder, 'Saved. Type to replace.');
  const url = saved.querySelector('#remoteWebhookUrl');
  assert.equal(url.value, '', 'the saved address is never put back in the field');
  assert.equal(url.placeholder, 'Saved: https://ntfy.example.home/…. Type to replace.');
  assert.ok(!saved.innerHTML.includes('ntfy.example.home/jenny'));
  assert.equal(saved.querySelector('[data-remote-action="hook-clear"]').textContent.trim(), 'Remove token');
  assert.match(text(saved.querySelector('details[data-remote-fold="hook"]')), /The token is kept in this PC’s secure store and is never shown again\./);
  assert.ok(!saved.innerHTML.includes('secret'), 'a saved token is not in the markup');
});

test('the own-service fold switch follows webhook_enabled, and a row under Force local is greyed', () => {
  const on = draw(snap({ settings: settings({ webhook_enabled: true }) }), { folds: { hook: true } });
  assert.equal(toggle(on, 'remoteWebhookOn').getAttribute('aria-checked'), 'true');
  const off = draw(OFF, { folds: { hook: true } });
  assert.equal(toggle(off, 'remoteWebhookOn').disabled, true);
  assert.equal(off.querySelector('#remoteWebhookUrl').disabled, true);
  assert.equal(off.querySelector('#remoteWebhookToken').disabled, true);
});

test('a row sentence under a failed call shows in that row, never a raw code', () => {
  const root = draw(snap(), { notes: { master: words.failure({ ok: false, error_code: 'CMP-REMOTE-0102', reason: 'not_reachable' }) } });
  assert.match(text(root), /Remote Control is not answering\. Try again in a moment\./);
  assert.ok(!/CMP-REMOTE|not_reachable/.test(text(root)));
});

const FAILURES = [
  [{ ok: false, reason: 'device_limit', error_code: 'CMP-REMOTE-0113' }, 'Five phones are paired, which is the most Jenny allows. Remove one to add another.'],
  [{ ok: false, reason: 'invalid_request', detail: 'bad_bind' }, 'That network is not available on this PC.'],
  [{ ok: false, reason: 'invalid_request', detail: 'bad_webhook_url' }, 'That address cannot be used. Use an https address. http works only for a private network or Tailscale address.'],
  [{ ok: false, reason: 'invalid_request', detail: 'bad_webhook_token' }, 'That token cannot be saved. It can use letters, numbers and symbols, up to 256 characters, with no spaces.'],
  [{ ok: false, reason: 'invalid_request', detail: 'remote_off' }, 'Turn on Remote Control first.'],
  [{ ok: false, reason: 'not_found' }, 'That phone was already removed.'],
  [{ ok: false, reason: 'pairing_closed' }, 'The pairing window closed. Press Add a phone for a new one.'],
  [{ ok: false, reason: 'rate_limited' }, 'Too many tries. Wait a moment, then try again.'],
  [{ ok: false, reason: 'disabled' }, 'Remote Control is switched off by JENNY_ENABLE_REMOTE_CONTROL=0.'],
  [{ ok: false, reason: 'something_new', detail: 'whatever' }, 'That did not work. Try again.'],
  [undefined, 'That did not work. Try again.'],
  [null, 'That did not work. Try again.'],
];
for (const [answer, sentence] of FAILURES) {
  test(`failure words: ${JSON.stringify(answer)}`, () => assert.equal(words.failure(answer), sentence));
}

test('failure words: a refused address is "not an https address" for the own address and "not available" elsewhere', () => {
  const refused = { ok: false, reason: 'invalid_request', detail: 'bad_origin' };
  assert.equal(words.failure(refused, { origin: 'custom' }), 'That is not an https address.');
  assert.equal(words.failure(refused), 'That address is not available any more. Press Check again.');
});

test('each phone row has a quiet Rename action that names the phone; the row shows the name escaped', () => {
  const root = draw(snap({ devices: [phone(DEV_A, '<img src=x onerror=alert(1)>')] }));
  const rename = action(root, 'device-rename', DEV_A);
  assert.equal(rename.textContent.trim(), 'Rename');
  assert.equal(rename.getAttribute('aria-label'), 'Rename <img src=x onerror=alert(1)>');
  assert.ok(rename.className.includes('btn--ghost'), 'quiet, like the row’s other action');
  assert.equal(rename.disabled, false);
  assert.equal(root.querySelector('img'), null, 'a phone label is text, never markup');
  assert.equal(root.querySelector('#remoteRenameInput'), null);
  assert.equal(draw(snap({ devices: [phone(DEV_A, 'A')] }), {}, 'flag').querySelector('[data-remote-action="device-rename"]').disabled, true);
});

test('a phone in edit mode shows a text field with its name, Save and Cancel; the other rows stay as they were', () => {
  const root = draw(snap({ devices: [phone(DEV_A, 'Pixel "9"'), phone(DEV_B, 'iPad')] }), { editing: DEV_A, drafts: { rename: 'Kitchen <b>tablet</b>' } });
  const input = root.querySelector('#remoteRenameInput');
  assert.equal(input.value, 'Kitchen <b>tablet</b>');
  assert.equal(input.getAttribute('aria-label'), 'Name for Pixel "9"');
  assert.equal(root.querySelectorAll('#remoteRenameInput').length, 1);
  assert.equal(input.closest('[data-device-id]').getAttribute('data-device-id'), DEV_A);
  assert.equal(action(root, 'device-rename-save', DEV_A).textContent.trim(), 'Save');
  assert.equal(action(root, 'device-rename-cancel', DEV_A).textContent.trim(), 'Cancel');
  assert.equal(action(root, 'device-rename', DEV_A), null, 'the editing row has no Rename');
  assert.ok(action(root, 'device-rename', DEV_B), 'the other row keeps its Rename');
  assert.equal(root.querySelector('b'), null, 'the typed text is escaped');
  // Without a draft the field starts from the current name.
  assert.equal(draw(snap({ devices: [phone(DEV_A, 'Pixel 9')] }), { editing: DEV_A }).querySelector('#remoteRenameInput').value, 'Pixel 9');
  // A phone that is no longer listed leaves nothing in edit mode.
  assert.equal(draw(snap({ devices: [phone(DEV_B, 'iPad')] }), { editing: DEV_A }).querySelector('#remoteRenameInput'), null);
  assert.equal(action(draw(snap({ devices: [phone(DEV_A, 'A')] }), { editing: DEV_A, busy: ['device-rename-save' + DEV_A] }), 'device-rename-save', DEV_A).disabled, true);
});

test('Advanced: a fold at the foot of the page, closed, with the port prefilled and its one help line', () => {
  const root = draw(snap({ settings: settings({ port: 47999 }) }));
  const fold = root.querySelector('details[data-remote-fold="advanced"]');
  assert.equal(fold.open, false);
  assert.equal(fold.querySelector('summary').textContent, 'Advanced');
  assert.equal(root.querySelector('.settings-card-header ~ *:last-child'), fold, 'the last thing on the page');
  const input = fold.querySelector('#remotePortInput');
  assert.equal(input.type, 'number');
  assert.equal(input.value, '47999');
  assert.equal(input.min, '1024');
  assert.equal(input.max, '65535');
  assert.equal(fold.querySelector('[data-remote-action="port-save"]').textContent.trim(), 'Save');
  assert.match(text(fold), /Port.*Change this only if another program uses the port\. Phones on home Wi-Fi then have to be added again, and Tailscale has to be pointed at the new port: run the command under Away from home once more\./);
  assert.equal(draw(snap(), { folds: { advanced: true } }).querySelector('details[data-remote-fold="advanced"]').open, true);
  assert.equal(draw(snap(), { drafts: { port: '50000' } }).querySelector('#remotePortInput').value, '50000');
  assert.match(text(draw(snap(), { notes: { port: words.portRange(1024, 65535) } })), /Use a port between 1024 and 65535\./);
  assert.equal(draw(snap(), {}, 'bridge').querySelector('#remotePortInput').disabled, true);
});

test('the port limits the page checks match the service’s own', () => {
  const config = require('../../services/shell-config-remote-control');
  assert.deepEqual({ ...view.PORT_LIMITS }, { min: config.MIN_PORT, max: config.MAX_PORT });
  assert.equal(view.LABEL_MAX, require('../../services/remote/remote-limits').REMOTE_LIMITS.DEVICE_LABEL_MAX);
});

test('failure words: a refused name reads as one fixed sentence', () => {
  assert.equal(words.failure({ ok: false, reason: 'invalid_request', detail: 'bad_label' }, { rename: true }), 'That name could not be saved.');
  assert.equal(words.failure({ ok: false, reason: 'not_found' }, { rename: true }), 'That name could not be saved.');
  assert.equal(words.failure(null, { rename: true }), 'That name could not be saved.');
});

// R16 and T16: the Direct LAN warning says what a captured session allows, not only that the traffic can be read; the push
// opt-in names the third party that carries the alert. The phone's own notes are asserted in remote-pwa-settings.test.js.
test('the Wi-Fi warning and the alerts line name the command-approval risk and the push service', () => {
  const lan = draw(snap({ settings: settings({ allow_lan: true }), lan: { allowed: true, address: '192.168.1.24', reason: '' },
    origins: [{ origin: LAN_ORIGIN, transport: 'lan_http', kind: 'lan' }] }));
  assert.match(text(lan.querySelector('.remote-set-warn')), /can prompt Jenny and approve commands on this PC/);
  const alerts = fieldText(draw(snap()), 'remoteAlertsRow');
  assert.match(alerts, /push service \(Apple, Google or Mozilla\)/);
  assert.match(alerts, /no message text/);
  assert.ok(!/Status page/.test(text(draw(snap({ settings: settings({ push_enabled: true }) })))), 'the phone has no Status page');
});

test('Keep this PC awake: the first row when away, with three choices, greyed with the page reason like its neighbours', () => {
  const root = draw(snap({ settings: settings({ keep_awake: 'plugged_in' }) }));
  const group = root.querySelector('[data-remote-group="away"]');
  assert.equal(group.querySelector('[data-settings-field]'), field(root, 'remoteAwakeRow'));
  assert.match(fieldText(root, 'remoteAwakeRow'), /Keep this PC awake A sleeping PC cannot be reached\. The screen may still turn off, and closing a laptop lid may still put it to sleep\./);
  const select = root.querySelector('#remoteKeepAwake');
  assert.deepEqual([...select.options].map((o) => [o.value, o.textContent]), [['off', 'Never'], ['plugged_in', 'While plugged in'], ['always', 'Always']]);
  assert.equal(select.value, 'plugged_in');
  assert.equal(select.disabled, false);
  assert.equal(draw(OFF).querySelector('#remoteKeepAwake').disabled, true);
  assert.match(fieldText(draw(OFF), 'remoteAwakeRow'), /Turn on Remote Control first\./);
});

test('the Tailscale detail says, under the addresses, to use the address only for Jenny', () => {
  const line = /Use this address only for Jenny: other apps on the same address receive the phone’s sign-in too\. They cannot use Full control with it\./;
  assert.match(text(draw(snap(), { folds: { ts: true } }).querySelector('[data-remote-detail="ts"]')), line);
  assert.doesNotMatch(text(draw(snap({ origins: [] }), { folds: { ts: true } })), line, 'no address, no line');
});
