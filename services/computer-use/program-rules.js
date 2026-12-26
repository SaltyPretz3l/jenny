'use strict';

/* services/computer-use/program-rules.js: which programs computer use may touch (row 196).
 *
 * Three kinds, decided from the real program's file as the helper's `program.identify` names it (a
 * Store app's frame is never what is judged):
 * - never: a way to run anything or to change the system, a store of passwords, a way into another PC, and
 *   Jenny itself. Never granted, never looked at. Everything under the Windows folder (this one, or an older
 *   one such as C:\Windows.old) is here unless it is on a short allowlist, because Settings, Explorer, Task
 *   Manager, the registry, the consoles, the script and installer hosts all live there. So is every program
 *   run from a network share: whoever owns the share can change it after the owner said yes (JB-574).
 * - view_only: web browsers and terminals (owner decisions D3 and D4), and what holds one: code editors with
 *   a terminal, file transfer programs with saved logins, other AI agents (JB-575). A grant lets Jenny see
 *   the window; the helper is never asked to click or type in it.
 * - grantable: everything else, asked for program by program.
 * A path that cannot be judged (empty, relative, not a program file) is `never`: every caller fails closed.
 * The consoles and system tools are known by the name they were built with too, so a renamed or copied one is
 * judged as what it is. Any other renamed program is judged by its file name: the card shows its path.
 * At the moment of input the helper checks again that the window belongs to the granted program and not to
 * Jenny; it does not know these lists. */

const path = require('node:path');

// Under the Windows folder, only these may be granted.
const WINDOWS_ALLOWLIST = new Set(['notepad.exe', 'mspaint.exe', 'charmap.exe', 'write.exe']);
// The classic consoles, wherever a copy of them is: terminals, so view only (D4), never driven.
const WINDOWS_VIEW_ONLY = new Set(['conhost.exe', 'cmd.exe', 'powershell.exe', 'powershell_ise.exe']);
// Windows' own tools, wherever a copy of them is and whatever it is called (JB-574). Any other program that runs in a
// console window is told by that window's class (computer-use-service.js).
const SYSTEM_NAMES = new Set([
  'explorer.exe', 'regedit.exe', 'regedt32.exe', 'mmc.exe', 'mstsc.exe', 'taskmgr.exe', 'perfmon.exe', 'resmon.exe',
  'msconfig.exe', 'wscript.exe', 'cscript.exe', 'mshta.exe', 'rundll32.exe', 'regsvr32.exe', 'msiexec.exe', 'reg.exe',
  'schtasks.exe', 'wmic.exe', 'wsl.exe', 'wslhost.exe', 'wslg.exe', 'ssh.exe', 'systemsettings.exe',
]);

// Outside the Windows folder, programs that run anything or hold secrets.
const NEVER_NAMES = new Set([
  // Jenny, any instance and any build; electron.exe is Jenny run from her sources.
  'jenny.exe', 'electron.exe',
  // Script, installer and code hosts.
  'python.exe', 'pythonw.exe', 'py.exe', 'pyw.exe', 'node.exe', 'deno.exe', 'bun.exe',
  'autohotkey.exe', 'autohotkey32.exe', 'autohotkey64.exe', 'autohotkeyux.exe',
  'bash.exe', 'sh.exe', 'git-bash.exe', 'mintty.exe', 'rgui.exe', 'unigetui.exe',
  // Password managers and authenticators.
  '1password.exe', 'keepass.exe', 'keepassxc.exe', 'bitwarden.exe', 'dashlane.exe', 'lastpass.exe',
  'enpass.exe', 'roboform.exe', 'nordpass.exe', 'proton pass.exe', 'protonpass.exe', 'keeperpasswordmanager.exe', 'keeper.exe',
  'pwsafe.exe', 'authy desktop.exe', 'authy.exe', 'yubico authenticator.exe', 'yubioath-desktop.exe', 'authenticator.exe',
  // Another PC's screen.
  'windows365.exe', 'windowsapp.exe', 'msrdc.exe', 'msrdcw.exe', 'anydesk.exe', 'teamviewer.exe', 'rustdesk.exe', 'parsecd.exe',
  'parsec.exe', 'mremoteng.exe', 'vncviewer.exe', 'tvnviewer.exe', 'moonlight.exe',
]);
// An installer runs whatever it carries: ChromeSetup.exe, Foo-Installer.exe, unins000.exe.
const INSTALLER_NAME = /setup|install|^unins\d/;

// Web browsers, terminals and the programs that hold one: looked at, never driven.
const VIEW_ONLY_NAMES = new Set([
  'chrome.exe', 'msedge.exe', 'firefox.exe', 'brave.exe', 'opera.exe', 'opera_gx.exe', 'vivaldi.exe',
  'arc.exe', 'iexplore.exe', 'librewolf.exe', 'waterfox.exe', 'thorium.exe', 'chromium.exe', 'zen.exe', 'floorp.exe',
  'browser.exe', 'duckduckgo.exe', 'palemoon.exe', 'whale.exe', 'comet.exe', 'mullvadbrowser.exe', 'seamonkey.exe',
  'windowsterminal.exe', 'wt.exe', 'openconsole.exe', 'pwsh.exe', 'alacritty.exe', 'wezterm-gui.exe',
  'hyper.exe', 'tabby.exe', 'conemu.exe', 'conemu64.exe', 'cmder.exe', 'kitty.exe', 'putty.exe', 'warp.exe', 'termius.exe',
  'securecrt.exe', 'mobaxterm.exe', 'xshell.exe', 'rio.exe', 'ghostty.exe', 'winscp.exe', 'filezilla.exe', 'cyberduck.exe',
  // Code editors with a terminal of their own.
  'code.exe', 'code - insiders.exe', 'vscodium.exe', 'cursor.exe', 'windsurf.exe', 'antigravity.exe', 'kiro.exe', 'zed.exe', 'devenv.exe',
  'idea64.exe', 'pycharm64.exe', 'webstorm64.exe', 'phpstorm64.exe', 'rider64.exe', 'clion64.exe', 'goland64.exe', 'rubymine64.exe',
  'rustrover64.exe', 'datagrip64.exe', 'dataspell64.exe', 'studio64.exe', 'fleet.exe', 'eclipse.exe', 'rstudio.exe', 'emacs.exe',
  // Other AI agents, which act on what is typed to them.
  'claude.exe', 'chatgpt.exe', 'codex.exe', 'copilot.exe',
]);

const KINDS = Object.freeze(['never', 'view_only', 'grantable']);

/** The same file whatever the spelling: lower case, back slashes, no `\\?\` prefix. */
function normalizeProgramPath(value) {
  let text = String(value || '').trim().replace(/\//g, '\\');
  if (text.toLowerCase().startsWith('\\\\?\\unc\\')) text = `\\\\${text.slice(8)}`;
  else if (text.startsWith('\\\\?\\')) text = text.slice(4);
  return text.toLowerCase();
}

function isUnder(file, folder) {
  if (!folder) return false;
  const root = normalizeProgramPath(folder).replace(/\\+$/, '');
  return Boolean(root) && file.startsWith(`${root}\\`);
}

// Any Windows folder at the top of a drive: this one's, another disk's or what an upgrade left behind.
const WINDOWS_FOLDER = /^[a-z]:\\windows(?:\.old[^\\]*)?\\/;
const DRIVE_FILE = /^[a-z]:\\.*\.exe$/s;

/** The name to judge: a console or system tool's own when the file was built as one, else the file's. */
function judgedName(file, readOriginalName) {
  const original = readOriginalName ? String(readOriginalName(file) || '') : '';
  return SYSTEM_NAMES.has(original) || WINDOWS_VIEW_ONLY.has(original) ? original : path.win32.basename(file);
}

/**
 * The kind of one program file.
 * @param {string} programPath the real program's full path, as the helper named it
 * @param {object} [options]
 * @param {string} [options.windowsDir] the Windows folder (default `%SystemRoot%`, then `C:\Windows`)
 * @param {string[]} [options.jennyPrograms] Jenny's own program files (this instance's `process.execPath`)
 * @param {(file: string) => string} [options.readOriginalName] the name a file was built with, lower case
 * @returns {'never'|'view_only'|'grantable'}
 */
function programKind(programPath, { windowsDir, jennyPrograms = [], readOriginalName } = {}) {
  const file = normalizeProgramPath(programPath);
  if (!DRIVE_FILE.test(file)) return 'never';
  if (file.split('\\').some((part) => part === '..' || part === '.')) return 'never';
  if (jennyPrograms.some((jenny) => normalizeProgramPath(jenny) === file)) return 'never';
  const name = judgedName(file, readOriginalName);
  if (NEVER_NAMES.has(name) || SYSTEM_NAMES.has(name) || INSTALLER_NAME.test(name.slice(0, -4))) return 'never';
  if (WINDOWS_VIEW_ONLY.has(name) || VIEW_ONLY_NAMES.has(name)) return 'view_only';
  const inWindows = WINDOWS_FOLDER.test(file) || isUnder(file, windowsDir || process.env.SystemRoot || 'C:\\Windows');
  return inWindows && !WINDOWS_ALLOWLIST.has(name) ? 'never' : 'grantable';
}

/** May the helper send input to a program of this kind? Only a granted, grantable program. */
function allowsInput(kind) {
  return kind === 'grantable';
}

module.exports = {
  KINDS,
  NEVER_NAMES,
  VIEW_ONLY_NAMES,
  WINDOWS_ALLOWLIST,
  WINDOWS_VIEW_ONLY,
  allowsInput,
  normalizeProgramPath,
  programKind,
};
