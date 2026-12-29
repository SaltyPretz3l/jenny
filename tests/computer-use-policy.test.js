'use strict';
// new-test-file: services/computer-use/ is a new surface (row 196): its program rules and grant gate.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { allowsInput, normalizeProgramPath, programKind } = require('../services/computer-use/program-rules');
const { programOriginalName } = require('../services/computer-use/program-original-name');
const { createGrantGate } = require('../services/computer-use/grant-gate');
const { buildExpect } = require('../services/computer-use/expect');

const WIN = 'C:\\Windows';
const kind = (file, options = {}) => programKind(file, { windowsDir: WIN, ...options });

test('paths compare without case, slash direction or the long-path prefix', () => {
  assert.equal(normalizeProgramPath('\\\\?\\C:\\Windows\\Notepad.EXE'), 'c:\\windows\\notepad.exe');
  assert.equal(normalizeProgramPath('C:/Games/Game.exe'), 'c:\\games\\game.exe');
  assert.equal(normalizeProgramPath('\\\\?\\UNC\\Server\\Share\\a.exe'), '\\\\server\\share\\a.exe');
  assert.equal(normalizeProgramPath(null), '');
});

test('everything under the Windows folder is never granted, but for a short allowlist', () => {
  for (const file of [
    'C:\\Windows\\explorer.exe',
    'C:\\Windows\\System32\\Taskmgr.exe',
    'C:\\Windows\\regedit.exe',
    'C:\\Windows\\System32\\mmc.exe',
    'C:\\Windows\\System32\\wscript.exe',
    'C:\\Windows\\SysWOW64\\cscript.exe',
    'C:\\Windows\\System32\\mshta.exe',
    'C:\\Windows\\System32\\rundll32.exe',
    'C:\\Windows\\ImmersiveControlPanel\\SystemSettings.exe',
    'C:\\Windows\\System32\\consent.exe',
    '\\\\?\\c:\\windows\\system32\\WSL.EXE',
  ]) {
    assert.equal(kind(file), 'never', file);
  }
  assert.equal(kind('C:\\Windows\\System32\\notepad.exe'), 'grantable');
  assert.equal(kind('C:\\Windows\\System32\\mspaint.exe'), 'grantable');
});

test('the classic consoles and the browsers and terminals elsewhere are view only', () => {
  for (const file of [
    'C:\\Windows\\System32\\conhost.exe',
    'C:\\Windows\\System32\\cmd.exe',
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Mozilla Firefox\\firefox.exe',
    'C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminal_1.21_x64__8wekyb3d8bbwe\\WindowsTerminal.exe',
  ]) {
    assert.equal(kind(file), 'view_only', file);
  }
  assert.equal(allowsInput('view_only'), false);
});

test('Jenny, script hosts and password managers are never granted wherever they are', () => {
  for (const file of [
    'C:\\Program Files\\Jenny\\Jenny.exe',
    'D:\\Portable\\jenny.exe',
    'C:\\Python313\\python.exe',
    'C:\\Users\\me\\AppData\\Local\\Programs\\Python\\Python313\\pythonw.exe',
    'C:\\Program Files\\nodejs\\node.exe',
    'C:\\Program Files\\AutoHotkey\\v2\\AutoHotkey64.exe',
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files\\KeePassXC\\KeePassXC.exe',
    'C:\\Users\\me\\AppData\\Local\\1Password\\app\\8\\1Password.exe',
    'C:\\Users\\me\\AppData\\Local\\Programs\\ProtonPass\\ProtonPass.exe',
    'D:\\Work\\jenny\\node_modules\\electron\\dist\\electron.exe', // Jenny run from her sources
    'C:\\Program Files (x86)\\AnyDesk\\AnyDesk.exe',
    'C:\\Users\\me\\Downloads\\ChromeSetup.exe',
    'C:\\Program Files\\App\\unins000.exe',
  ]) {
    assert.equal(kind(file), 'never', file);
  }
  const mine = 'D:\\Apps\\Mine\\mine.exe';
  assert.equal(kind(mine), 'grantable');
  assert.equal(kind(mine, { jennyPrograms: [mine.toUpperCase()] }), 'never');
});

test('JB-575: what holds a terminal, a saved login or another agent is view only', () => {
  for (const name of ['Code.exe', 'Cursor.exe', 'devenv.exe', 'idea64.exe', 'WinSCP.exe', 'filezilla.exe', 'MobaXterm.exe', 'Warp.exe', 'zen.exe', 'claude.exe', 'ChatGPT.exe']) {
    assert.equal(kind(`C:\\Program Files\\Vendor\\${name}`), 'view_only', name);
  }
});

test('JB-574: a console or a system tool is judged as one wherever it is and whatever it is called', () => {
  for (const file of ['D:\\Tools\\regedit.exe', 'D:\\Tools\\mmc.exe', 'D:\\Tools\\mstsc.exe', 'D:\\Tools\\taskmgr.exe', 'C:\\Windows.old\\Windows\\System32\\fodhelper.exe', 'E:\\Windows\\System32\\fodhelper.exe']) {
    assert.equal(kind(file), 'never', file);
  }
  for (const file of ['D:\\Tools\\cmd.exe', 'D:\\Tools\\powershell.exe', 'C:\\Windows.old\\Windows\\System32\\cmd.exe']) assert.equal(kind(file), 'view_only', file);
  for (const file of ['\\\\srv\\share\\cmd.exe', '\\\\srv\\share\\tools\\viewer.exe', '\\\\?\\UNC\\srv\\share\\viewer.exe']) assert.equal(kind(file), 'never', file);

  const built = (name) => kind('C:\\Users\\x\\Tools\\notes.exe', { readOriginalName: () => name });
  assert.deepEqual([built('cmd.exe'), built('regedit.exe'), built('notes.exe'), built('')], ['view_only', 'never', 'grantable', 'grantable']);
  // Many apps keep the name of the kit they were built with, so only Windows' own names count.
  assert.equal(built('electron.exe'), 'grantable');
  // JB-592: a renamed copy of a listed program, and any tool of the Windows folder.
  assert.deepEqual([built('autohotkey64.exe'), built('putty.exe'), built('python.exe')], ['never', 'view_only', 'never']);
  assert.equal(kind('C:\\Users\\x\\Tools\\Code.exe', { readOriginalName: () => 'python.exe' }), 'never', 'the stricter of its two names');
  for (const name of ['mini_installer.exe', 'setup.exe', 'setup', 'unins000.exe', '7zs.sfx.exe', '7zsd.sfx', 'wextract.exe']) assert.equal(built(name), 'never', `an installer by its built name (JB-611): ${name}`);
  const windows = (name) => kind('C:\\Users\\x\\Tools\\notes.exe', { readOriginalName: () => name, isWindowsProgram: (asked) => asked !== 'mine.exe' });
  assert.deepEqual([windows('credwiz.exe'), windows('notepad.exe'), windows('mine.exe'), windows('electron.exe')], ['never', 'grantable', 'grantable', 'grantable']);
});

test('JB-574: the name a program was built with is read from the file itself', { skip: process.platform !== 'win32' && 'needs a Windows program' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'original-name-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const copy = path.join(dir, 'notes.exe');
  fs.copyFileSync(path.join(process.env.SystemRoot, 'System32', 'cmd.exe'), copy);
  assert.equal(programOriginalName(copy), 'cmd.exe');
  assert.equal(createGrantGate({ windowsDir: WIN }).judge(copy), 'view_only');
  assert.equal(createGrantGate({ windowsDir: WIN, realPath: () => '\\\\nas\\share\\notes.exe' }).judge('Z:\\notes.exe'), 'never', 'a mapped drive');
  const tool = path.join(dir, 'SystemPropertiesAdvanced.exe');
  fs.copyFileSync(path.join(process.env.SystemRoot, 'System32', 'SystemPropertiesAdvanced.exe'), tool);
  assert.equal(createGrantGate().judge(tool), 'never', 'a Windows tool on no list, copied out of the Windows folder (JB-592)');
  // JB-593: a lookup Windows refuses is answered by the nearest folder it allows; a drive that has none is a share.
  const refused = (allowed) => createGrantGate({ windowsDir: WIN, realPath: (file) => {
    if (!Object.hasOwn(allowed, file)) throw Object.assign(new Error('refused'), { code: 'EPERM' });
    return allowed[file];
  } }).judge('Z:\\Apps\\viewer.exe');
  assert.deepEqual([refused({}), refused({ 'Z:\\': '\\\\nas\\share' }), refused({ 'Z:\\': 'Z:\\' })], ['never', 'never', 'grantable']);
  // The answer follows the file, and a file Windows could not run says nothing.
  const whole = fs.readFileSync(copy);
  for (const bytes of [Buffer.alloc(0), Buffer.from('MZ'), whole.subarray(0, 4096), Buffer.concat([whole.subarray(0, 300), Buffer.alloc(9000, 0xff)])]) {
    fs.writeFileSync(copy, bytes);
    assert.equal(programOriginalName(copy), '');
  }
  assert.equal(programOriginalName(path.join(dir, 'missing.exe')), '');
});

// The smallest program file with one section and, when asked, one manifest.
function programFile({ section = '.rsrc', manifest = '', behind = '' } = {}) {
  const file = Buffer.alloc(1024);
  file.write('MZ');
  file.writeUInt32LE(64, 60);
  file.write('PE\0\0', 64, 'latin1');
  file.writeUInt16LE(1, 70); // sections
  file.writeUInt16LE(224, 84); // optional header
  file.writeUInt16LE(0x10b, 88);
  if (manifest) file.writeUInt32LE(0x1000, 88 + 96 + 16);
  file.write(section, 312, 'latin1');
  for (const [at, value] of [[12, 0x1000], [16, 512], [20, 512]]) file.writeUInt32LE(value, 312 + at);
  for (const [at, id, next] of [[0, 24, 24], [24, 1, 48], [48, 1033, 72]]) { // type, name, language
    file.writeUInt16LE(1, 512 + at + 14);
    file.writeUInt32LE(id, 512 + at + 16);
    file.writeUInt32LE(next, 512 + at + 20);
  }
  file.writeUInt32LE(0x1000 + 96, 512 + 72);
  file.writeUInt32LE(manifest.length, 512 + 76);
  file.write(manifest, 512 + 96, 'latin1');
  return Buffer.concat([file, Buffer.from(behind, 'latin1')]);
}

test('JB-630: an installer is known by how it was made, whatever it is called and though it names nothing', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carrier-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const judged = (parts, index) => {
    const file = path.join(dir, `app${index}.exe`);
    fs.writeFileSync(file, programFile(parts));
    return kind('C:\\Users\\x\\app.exe', { readOriginalName: () => programOriginalName(file) });
  };
  const installers = [{ manifest: '<assemblyIdentity name="Nullsoft.NSIS.exehead"/>' }, { manifest: '<assemblyIdentity name="JR.Inno.Setup"/>' },
    { section: '.wixburn' }, { behind: '7z\xbc\xaf\x27\x1c' }, { behind: '\xef\xbb\xbf;!@Install@!UTF-8!' }, { behind: 'Rar!\x1a\x07\x01' },
    // JB-654: more kits, and an archive that starts further on.
    { manifest: '<description>InstallShield setup</description>' }, { manifest: 'UnZipSFX 6.00' }, { section: '_winzip_' },
    { behind: `${'\0'.repeat(900)}7z\xbc\xaf\x27\x1c` }, { behind: '\0\0ISSetupStream' }, { behind: `${'x'.repeat(2 * 1024 * 1024)}ADVINSTSFX${'s'.repeat(9000)}` },
    { manifest: Buffer.from('SquirrelTemp', 'utf16le').toString('latin1') },
    // JB-668: kits by their own words, Qt's by its mark near the end, install4j by its files, and an archive far behind.
    { manifest: 'BitRock InstallBuilder' }, { manifest: 'Install Creator' }, { manifest: 'Wise Installation Wizard' }, { manifest: 'Smart Install Maker' },
    { behind: `data\xf8\x68\xd6\x99\x1c\x0a\x63\xc2${'s'.repeat(9000)}` }, { manifest: 'install4j', behind: 'x'.repeat(1024 * 1024) },
    { behind: `${'\0'.repeat(3 * 1024 * 1024)}7z\xbc\xaf\x27\x1c` },
    // JB-695: further still, and across the edge of two reads.
    { behind: `${'\0'.repeat(20 * 1024 * 1024)}Rar!\x1a\x07\x01${'s'.repeat(90000)}` }, { behind: `${'\0'.repeat(8 * 1024 * 1024 - 3)}7z\xbc\xaf\x27\x1c${'s'.repeat(90000)}` }];
  assert.deepEqual(installers.map(judged), installers.map(() => 'never'));
  const others = [{}, { manifest: '<assemblyIdentity name="My.App"/>' }, { behind: 'PK\x03\x04' }, { manifest: 'install4j' }];
  assert.deepEqual(others.map((parts, index) => judged(parts, index + 30)), others.map(() => 'grantable'));
});

test('an ordinary program is grantable and allows input', () => {
  assert.equal(kind('D:\\Work\\demo-game\\target\\release\\client.exe'), 'grantable');
  assert.equal(kind('C:\\Program Files\\WindowsApps\\Microsoft.WindowsCalculator_11.2_x64__8wekyb3d8bbwe\\CalculatorApp.exe'), 'grantable');
  assert.equal(allowsInput('grantable'), true);
  assert.equal(allowsInput('never'), false);
});

test('a path that cannot be judged fails closed', () => {
  for (const file of ['', 'notepad.exe', 'C:\\Games\\game.bat', 'C:\\Games\\..\\Windows\\regedit.exe', 'relative\\x.exe', 'C:\\Games\\game']) {
    assert.equal(kind(file), 'never', JSON.stringify(file));
  }
});

test('the Windows folder defaults to SystemRoot', () => {
  const saved = process.env.SystemRoot;
  process.env.SystemRoot = 'D:\\Win';
  try {
    assert.equal(programKind('D:\\Win\\fodhelper.exe'), 'never');
    assert.equal(programKind('D:\\Other\\fodhelper.exe'), 'grantable');
  } finally {
    if (saved === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = saved;
  }
});

const GAME = 'D:/Work/demo-game/target/release/client.exe';
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';

function gate(options = {}) {
  return createGrantGate({ windowsDir: WIN, realPath: (file) => file, jennyPrograms: () => ['C:/Program Files/Jenny/Jenny.exe'], ...options });
}

function approver(answers) {
  const asked = [];
  const authorize = async (request) => {
    asked.push(request);
    return answers.length ? answers.shift() : false;
  };
  return { asked, authorize };
}

test('a grant asks a person once per chat with a one-off computer card', async () => {
  const g = gate();
  const { asked, authorize } = approver([true]);
  const call = g.forCall({ authorize, callId: 'c1', toolInput: { action: 'focus' } });
  const first = await call.ensureGranted(GAME, { name: 'demo-game', input: true });
  assert.equal(first.allowed, true);
  assert.equal(first.grant.kind, 'grantable');
  assert.equal(asked.length, 1);
  assert.equal(asked[0].tool_name, 'computer');
  assert.equal(asked[0].one_off_only, true);
  assert.deepEqual(asked[0].messageFields.computer_approval, {
    schema_version: 1, kind: 'grant', program_name: 'demo-game', program_path: GAME, view_only: false,
  });
  const again = await call.ensureGranted(GAME.toUpperCase(), { input: true });
  assert.equal(again.allowed, true);
  assert.equal(asked.length, 1);
  assert.deepEqual(g.list(), [{ program: GAME, name: 'demo-game', kind: 'grantable' }]);
  assert.ok(g.check(GAME, { input: true }));
});

test('never-granted programs are refused without a card, view-only ones never allow input', async () => {
  const g = gate();
  const { asked, authorize } = approver([true, true]);
  const call = g.forCall({ authorize, callId: 'c1' });
  assert.equal((await call.ensureGranted('C:/Windows/regedit.exe')).reason, 'never');
  assert.equal((await call.ensureGranted('C:/Program Files/Jenny/Jenny.exe')).reason, 'never');
  assert.equal((await call.allowOpen('C:/Windows/System32/wscript.exe')).reason, 'never');
  assert.equal((await call.ensureGranted(CHROME, { input: true })).reason, 'view_only');
  assert.equal(asked.length, 0);
  const look = await call.ensureGranted(CHROME, { name: 'Chrome' });
  assert.equal(look.allowed, true);
  assert.equal(asked[0].messageFields.computer_approval.view_only, true);
  assert.equal(g.check(CHROME), look.grant);
  assert.equal(g.check(CHROME, { input: true }), null);
});

test('a declined or unanswerable ask grants nothing', async () => {
  const g = gate();
  const declined = await g.forCall({ authorize: approver([false]).authorize }).ensureGranted(GAME);
  assert.deepEqual([declined.allowed, declined.reason], [false, 'declined']);
  const thrown = await g.forCall({ authorize: async () => { throw new Error('gone'); } }).ensureGranted(GAME);
  assert.equal(thrown.reason, 'declined');
  const nobody = await g.forCall({}).ensureGranted(GAME);
  assert.deepEqual([nobody.allowed, nobody.reason], [false, 'unanswerable']);
  assert.deepEqual(g.list(), []);
});

test('every open asks, even for a granted program, and a yes grants it', async () => {
  const g = gate();
  const { asked, authorize } = approver([true, true, false]);
  const call = g.forCall({ authorize });
  assert.equal((await call.allowOpen(GAME, { name: 'demo-game' })).allowed, true);
  assert.equal(asked[0].messageFields.computer_approval.kind, 'open');
  assert.ok(g.check(GAME, { input: true }));
  assert.equal((await call.allowOpen(GAME)).allowed, true);
  assert.equal((await call.allowOpen(GAME)).reason, 'declined');
  assert.equal(asked.length, 3);
  assert.ok(g.check(GAME), 'a declined open does not take the grant back');
});

test('the first file dialog of a granted program asks once; revoke and clear forget', async () => {
  const g = gate();
  const { asked, authorize } = approver([true, true, true, true]);
  const call = g.forCall({ authorize });
  assert.equal((await call.allowFileDialog(GAME)).reason, 'never', 'not granted yet');
  await call.ensureGranted(GAME);
  assert.equal((await call.allowFileDialog(GAME)).allowed, true);
  assert.equal((await call.allowFileDialog(GAME)).allowed, true);
  assert.deepEqual(asked.map((a) => a.messageFields.computer_approval.kind), ['grant', 'file_dialog']);
  assert.equal(g.revoke(GAME), true);
  assert.equal(g.check(GAME), null);
  await call.ensureGranted(GAME);
  assert.equal((await call.allowFileDialog(GAME)).allowed, true);
  assert.equal(asked.length, 4, 'a revoked program asks for its dialog again');
  g.clear();
  assert.deepEqual(g.list(), []);
});

test('a grant is judged again on every read and on the answer', async () => {
  let jenny = [];
  const g = gate({ jennyPrograms: () => jenny });
  const call = g.forCall({ authorize: approver([true]).authorize });
  await call.ensureGranted(GAME);
  assert.ok(g.check(GAME));
  jenny = [GAME];
  assert.equal(g.check(GAME), null, 'a program that became Jenny loses its grant');
  jenny = [];
  const slow = gate({ jennyPrograms: () => jenny });
  const pending = slow.forCall({ authorize: async () => { jenny = [GAME]; return true; } }).ensureGranted(GAME);
  assert.equal((await pending).reason, 'never');
  assert.deepEqual(slow.list(), []);
});

test('names and paths on the card carry no control characters and stay short', async () => {
  const g = gate();
  const { asked, authorize } = approver([true]);
  await g.forCall({ authorize }).ensureGranted(`C:/Games/${'x'.repeat(600)}.exe`, { name: 'evil\u0007\nname' });
  const card = asked[0].messageFields.computer_approval;
  assert.equal(card.program_name, 'evil name');
  assert.ok(card.program_path.length <= 512 && card.program_path.startsWith('...'));
});

test('the guard names the granted program and always denies Jenny', () => {
  const grant = { program: GAME, kind: 'grantable' };
  const jenny = { pids: [40, 41, 41, -1, 1.5, 2 ** 33], programs: ['C:/Program Files/Jenny/Jenny.exe', 'c:/program files/jenny/jenny.exe', '', 7] };
  assert.deepEqual(buildExpect({ hwnd: 591824, grant, jenny }), {
    hwnd: 591824, program: GAME, deny_pids: [40, 41], deny_programs: ['C:/Program Files/Jenny/Jenny.exe'],
  });
  const many = buildExpect({ hwnd: 1, grant, jenny: { pids: Array.from({ length: 400 }, (_, i) => i + 1), programs: ['C:/J.exe'] } });
  assert.equal(many.deny_pids.length, 256);
});

test('the guard is never built for a view-only grant, a missing window or without Jenny to deny', () => {
  const jenny = { pids: [1], programs: ['C:/J.exe'] };
  assert.throws(() => buildExpect({ hwnd: 1, grant: { program: CHROME, kind: 'view_only' }, jenny }), TypeError);
  assert.throws(() => buildExpect({ hwnd: 0, grant: { program: GAME, kind: 'grantable' }, jenny }), TypeError);
  assert.throws(() => buildExpect({ hwnd: 1, grant: null, jenny }), TypeError);
  assert.throws(() => buildExpect({ hwnd: 1, grant: { program: GAME, kind: 'grantable' }, jenny: { pids: [1] } }), TypeError);
});

test('JB-036: the host waits for a field check before every typed character', () => {
  const { HELPER_TIMEOUT_MS, helperTimeoutMs } = require('../services/computer-use/parse-input');
  const typed = (text) => helperTimeoutMs({ op: 'input.type', params: { text } });
  assert.equal(typed('ab') - HELPER_TIMEOUT_MS, 160);
  assert.equal(typed('a\nb') - HELPER_TIMEOUT_MS, 300);
  assert.ok(typed('x'.repeat(2000)) >= 2000 * 80, 'the longest text has 80 ms a character');
  assert.equal(helperTimeoutMs({ op: 'input.key', params: { hold_ms: 500 } }), HELPER_TIMEOUT_MS + 500);
});
