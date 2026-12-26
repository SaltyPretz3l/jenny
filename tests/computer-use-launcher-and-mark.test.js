'use strict';

// Launcher helper-window binding and post-click crosshair mark forwarding.

const test = require('node:test');
const assert = require('node:assert/strict');
const { formatForModel } = require('../services/computer-use/result-format');
const { findLauncherWindow, installRootOf } = require('../services/computer-use/launcher-match');
const { focused, setup, win } = require('./helpers/computer-use-world');

test('open binds a same-install-folder grantable helper window (e.g. Steam -> steamwebhelper) without a second ask, and refuses broad roots', async () => {
  assert.equal(installRootOf('C:\\Program Files (x86)\\Steam\\steam.exe'), 'c:\\program files (x86)\\steam');
  assert.equal(installRootOf('C:\\Users\\alice\\AppData\\Local\\Discord\\Update.exe'), 'c:\\users\\alice\\appdata\\local\\discord');
  assert.equal(installRootOf('C:\\Program Files\\app.exe'), '');
  assert.equal(installRootOf('C:\\Users\\alice\\Desktop\\app.exe'), '');
  assert.equal(installRootOf('C:\\Users\\alice\\OneDrive\\Desktop\\app.exe'), '');
  assert.equal(installRootOf('C:\\Users\\alice\\OneDrive\\app.exe'), '');
  assert.equal(installRootOf('C:\\Windows\\notepad.exe'), '');
  // JB-490: shared folders, where the programs beside this one are unrelated.
  for (const shared of [
    'C:\\Users\\alice\\OneDrive - Contoso\\app.exe',
    'C:\\Users\\alice\\OneDrive - Contoso\\Tools\\app.exe',
    'C:\\Users\\alice\\AppData\\Local\\Microsoft\\app.exe',
    'C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\app.exe',
    'C:\\Users\\alice\\AppData\\Local\\Temp\\unpacked\\app.exe',
    'C:\\ProgramData\\Microsoft\\app.exe',
    'D:\\Games\\app.exe',
    'C:\\Tools\\app.exe',
    '\\\\server\\share\\App\\app.exe',
  ]) assert.equal(installRootOf(shared), '', shared);
  assert.equal(installRootOf('D:\\Steam\\steam.exe'), 'd:\\steam');
  assert.equal(installRootOf('D:\\Games\\Melvor\\melvor.exe'), 'd:\\games\\melvor');

  const s = setup();
  const steamExe = 'C:\\Program Files (x86)\\Steam\\steam.exe';
  const helperExe = 'C:\\Program Files (x86)\\Steam\\bin\\cef\\steamwebhelper.exe';
  s.finder.find = async (name) => (name === 'Steam' ? [{ id: 'pf-steam', name: 'Steam', program: steamExe, source: 'start_menu' }] : []);
  s.finder.launch = async () => {
    s.world.windows.push(win(501, 901, 'Steam'));
    s.world.programs[501] = helperExe;
    return { ok: true };
  };
  const opened = await s.run({ action: 'open', name: 'Steam' });
  assert.equal(opened.status, 'done');
  assert.equal(s.asks.length, 1, 'single approval covers same-folder grantable helper');
  assert.ok(s.service.grants('chat-1').some((g) => g.program === helperExe), 'helper grant is listed and revocable');
  assert.equal(s.service.revoke('chat-1', helperExe), true);

  // JB-587: another program of the same folder, started in the wait, gets a card of its own.
  const other = async (decline) => {
    const o = setup({ decline });
    o.finder.find = async () => [{ id: 'pf-suite', name: 'Suite', program: 'C:\\Program Files\\Suite\\suite.exe', source: 'start_menu' }];
    o.finder.launch = async () => {
      o.world.windows.push(win(503, 903, 'Something else'));
      o.world.programs[503] = 'C:\\Program Files\\Suite\\admin.exe';
      return { ok: true };
    };
    const outcome = await o.run({ action: 'open', name: 'Suite' });
    return { status: outcome.status, kinds: o.asks.map((ask) => `${ask.kind}:${ask.name}`), granted: o.service.grants('chat-1').map((grant) => grant.name) };
  };
  assert.deepEqual(await other([]), { status: 'done', kinds: ['open:Suite', 'grant:admin'], granted: ['Suite', 'admin'] });
  assert.deepEqual(await other(['grant']), { status: 'declined', kinds: ['open:Suite', 'grant:admin'], granted: ['Suite'] });

  // A view-only browser exe inside an install root is never auto-bound as a grantable helper.
  const v = setup();
  const appExe = 'C:\\Program Files\\MyApp\\launcher.exe';
  const browserExe = 'C:\\Program Files\\MyApp\\chrome.exe';
  v.finder.find = async () => [{ id: 'pf-app', name: 'MyApp', program: appExe, source: 'start_menu' }];
  v.finder.launch = async () => {
    v.world.windows.push(win(502, 902, 'MyApp'));
    v.world.programs[502] = browserExe;
    return { ok: true };
  };
  const refused = await v.run({ action: 'open', name: 'MyApp' });
  assert.equal(refused.status, 'failed', 'view_only helper is never auto-bound');
});

test('click and move forward a crosshair mark to capture and report Last click coordinates in model text', async () => {
  const s = setup();
  await focused(s);
  s.world.reset();
  const clicked = await s.run({ action: 'click', x: 220, y: 302 });
  assert.equal(clicked.status, 'done');
  // JB-531: the helper is told which picture the point belongs to.
  assert.deepEqual(s.world.ops('capture')[0].args.mark, { x: 220, y: 302, width: 1280, height: 720 });
  assert.match(formatForModel(clicked), /Last click: \(220, 302\)/);

  s.world.reset();
  const shot = await s.run({ action: 'screenshot' });
  assert.equal(s.world.ops('capture')[0].args.mark, undefined, 'plain screenshot carries no click mark');
  assert.doesNotMatch(formatForModel(shot), /Last click:/);

  // If the helper reports marked=false (e.g. OOB or max_bytes fallback), model text must not claim a crosshair.
  const origRequest = s.world.host.request;
  s.world.host.request = async (op, args, options) => {
    const res = await origRequest(op, args, options);
    return op === 'capture' ? { ...res, marked: false } : res;
  };
  const fallback = await s.run({ action: 'click', x: 100, y: 100 });
  assert.equal(fallback.status, 'done');
  assert.equal(fallback.mark, undefined);
  assert.doesNotMatch(formatForModel(fallback), /Last click:/);
});

// ---- a helper window is covered only when this launch started it (JB-490) ----------------------

const OFFICE = 'C:\\Program Files\\Microsoft Office\\root\\Office16';
const item = (hwnd, pid, program, title = '') => ({ hwnd, pid, program: program, title, elevated: false });
const find = (open, extra) => findLauncherWindow(open, {
  launchedProgram: `${OFFICE}\\WINWORD.EXE`, launcherName: 'Word', judgeKind: () => 'grantable', ...extra,
});

test('an already-open window is never covered for its title, nor a new window of a process that was running', () => {
  const outlook = item(1, 11, `${OFFICE}\\OUTLOOK.EXE`, 'RE: Word draft - Outlook');
  const before = { priorHwnds: new Set([1]), priorPids: new Set([11]) };
  assert.equal(find([outlook], before), null);
  assert.equal(find([item(2, 11, outlook.program, 'Word')], before), null, 'a reminder window of the running Outlook');
  assert.equal(find([outlook], {}), null, 'nothing is known about before: fail closed');
  assert.equal(find([item(3, 33, `${OFFICE}\\splash.exe`)], before).window.hwnd, 3, 'a process started by the launch');
});

test('a launcher\'s own helper that was already running is still covered, told by its program file', () => {
  const root = 'C:\\Program Files (x86)\\Steam';
  const helper = item(5, 55, `${root}\\bin\\steamwebhelper.exe`, 'Friends');
  const other = item(6, 66, `${root}\\games\\other.exe`, 'Steam guide');
  const matched = findLauncherWindow([other, helper], {
    launchedProgram: `${root}\\steam.exe`, launcherName: 'Steam', judgeKind: () => 'grantable',
    priorHwnds: new Set([5, 6]), priorPids: new Set([55, 66]),
  });
  assert.equal(matched.window.hwnd, 5);
});

test('open does not take over an already-open program of the same suite, and a reused window handle is asked again', async () => {
  const s = setup();
  const word = `${OFFICE}\\WINWORD.EXE`;
  s.world.windows.push(win(601, 71, 'Word notes - Outlook'));
  s.world.programs[601] = `${OFFICE}\\OUTLOOK.EXE`;
  s.finder.find = async () => [{ id: 'w', name: 'Word', program: word }];
  const refused = await s.run({ action: 'open', name: 'Word' });
  assert.equal(refused.status, 'failed');
  assert.deepEqual(s.service.grants('chat-1').map((grant) => grant.program), [word]);

  // The splash's handle is given to the real window: the program must be asked for again.
  const r = setup();
  r.finder.find = async () => [{ id: 'w', name: 'Word', program: word }];
  r.finder.launch = async () => {
    r.world.windows.push(win(700, 80, 'Loading'));
    r.world.programs[700] = 'C:\\Other\\app\\other.exe';
    return { ok: true };
  };
  r.world.onSleep = () => {
    r.world.windows = r.world.windows.map((w) => (w.hwnd === 700 ? win(700, 81, 'Word') : w));
    r.world.programs[700] = word;
  };
  assert.equal((await r.run({ action: 'open', name: 'Word' })).status, 'done');
});
