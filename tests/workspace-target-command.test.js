'use strict';
// Row 224 B5: how a target's argv becomes one command line for the run-task shell, and
// how `${env:NAME}` stays a reference the shell reads (services/workspace-target-command.js).

const test = require('node:test');
const assert = require('node:assert/strict');

const { quoteArgv, shellLine, substituteEnvRefs, displayLine } = require('../services/workspace-target-command');

test('quoteArgv on win32: PowerShell call operator, every word single-quoted, quotes doubled', () => {
  assert.equal(quoteArgv(['cargo', 'build', '-p', 'demo'], 'win32'), "& 'cargo' 'build' '-p' 'demo'");
  assert.equal(quoteArgv(['node', 'my file.js'], 'win32'), "& 'node' 'my file.js'");
  assert.equal(quoteArgv(['echo', "it's"], 'win32'), "& 'echo' 'it''s'");
  assert.equal(quoteArgv(['echo', '$(calc)'], 'win32'), "& 'echo' '$(calc)'");
  assert.equal(quoteArgv(['cl', 'c:\\dir\\'], 'win32'), "& 'cl' 'c:\\dir\\'");
});

test('quoteArgv never writes a value: ${env:NAME} becomes the shell\'s own reference', () => {
  assert.equal(
    quoteArgv(['serve', '--port', '${env:PORT}', 'pre-${env:A}-post', "it's${env:B}"], 'win32'),
    "& 'serve' '--port' ('' + ${env:PORT}) ('' + 'pre-' + ${env:A} + '-post') ('' + 'it''s' + ${env:B})",
  );
  assert.equal(
    quoteArgv(['serve', '--port', '${env:PORT}', 'pre-${env:A}-post', "it's${env:B}"], 'linux'),
    "'serve' '--port' \"${PORT}\" 'pre-'\"${A}\"'-post' 'it'\\''s'\"${B}\"",
  );
  // Not a reference: left as text inside the quotes.
  assert.equal(quoteArgv(['echo', '${env:}', '$PORT'], 'linux'), "'echo' '${env:}' '$PORT'");
});

test('shellLine keeps a PowerShell line as written and renames the reference for bash', () => {
  assert.equal(shellLine('serve --port ${env:PORT}', 'win32'), 'serve --port ${env:PORT}');
  assert.equal(shellLine('serve --port ${env:PORT} "${env:A}"', 'linux'), 'serve --port ${PORT} "${A}"');
  assert.equal(shellLine('npm run build', 'darwin'), 'npm run build');
  assert.equal(shellLine(undefined, 'linux'), '');
});

test('quoteArgv on win32 refuses what PowerShell cannot pass as written', () => {
  assert.equal(quoteArgv(['tool', ''], 'win32'), null, 'an empty argument is dropped by PowerShell');
  assert.equal(quoteArgv(['echo', 'x\u2019; calc'], 'win32'), null, 'a typographic quote ends the string');
  assert.equal(quoteArgv(['echo', 'x\u2018y'], 'win32'), null);
  assert.equal(quoteArgv(['cl', 'c:\\my dir\\'], 'win32'), null, 'a spaced word ending in a backslash');
  assert.equal(quoteArgv(['echo', 'say "hi"'], 'win32'), null);
  assert.equal(quoteArgv(['echo', 'a\nb'], 'win32'), null);
  assert.equal(quoteArgv(['echo', 'a\rb'], 'win32'), null);
  assert.equal(quoteArgv(['echo', 'a\u0000b'], 'win32'), null);
  assert.equal(quoteArgv([], 'win32'), null);
  assert.equal(quoteArgv(['', 'x'], 'win32'), null);
  assert.equal(quoteArgv(null, 'win32'), null);
  assert.equal(quoteArgv(['echo', 5], 'win32'), null);
});

test('quoteArgv on bash: every word single-quoted, a quote closed, escaped and reopened', () => {
  assert.equal(quoteArgv(['cargo', 'build'], 'linux'), "'cargo' 'build'");
  assert.equal(quoteArgv(['node', 'my file.js'], 'darwin'), "'node' 'my file.js'");
  assert.equal(quoteArgv(['echo', "it's"], 'linux'), "'echo' 'it'\\''s'");
  assert.equal(quoteArgv(['tool', ''], 'linux'), "'tool' ''");
  // A double quote is fine for bash: it is literal inside single quotes.
  assert.equal(quoteArgv(['echo', 'say "hi"'], 'linux'), "'echo' 'say \"hi\"'");
});

test('quoteArgv on bash refuses a newline, a NUL and an empty argv', () => {
  assert.equal(quoteArgv(['echo', 'a\nb'], 'linux'), null);
  assert.equal(quoteArgv(['echo', 'a\rb'], 'linux'), null);
  assert.equal(quoteArgv(['echo', 'a\u0000b'], 'linux'), null);
  assert.equal(quoteArgv([], 'linux'), null);
  assert.equal(quoteArgv([''], 'linux'), null);
});

test('substituteEnvRefs replaces present names, empties absent ones and leaves the rest alone', () => {
  const env = { HOME_DIR: '/home/me', PORT: '3000' };
  assert.equal(substituteEnvRefs('serve --port ${env:PORT} ${env:MISSING}x', env, 'linux'), 'serve --port 3000 x');
  assert.equal(substituteEnvRefs('${workspaceFolder} $PORT ${env:}', env, 'linux'), '${workspaceFolder} $PORT ${env:}');
  assert.equal(substituteEnvRefs('${env:port}', env, 'linux'), '', 'names are case-sensitive off Windows');
  assert.equal(substituteEnvRefs('', env, 'linux'), '');
});

test('substituteEnvRefs looks names up without case on win32', () => {
  const env = { Path: 'C:\\bin', PORT: '3000' };
  assert.equal(substituteEnvRefs('${env:PATH};${env:port}', env, 'win32'), 'C:\\bin;3000');
  assert.equal(substituteEnvRefs('${env:nope}', env, 'win32'), '');
});

test('displayLine shows the command as written, or argv joined, cut to 300 characters', () => {
  assert.equal(displayLine({ command: 'npm run build' }), 'npm run build');
  assert.equal(displayLine({ argv: ['cargo', 'run', '--', '${env:PORT}'] }), 'cargo run -- ${env:PORT}');
  assert.equal(displayLine({ argv: ['x'.repeat(400)] }).length, 300);
  assert.equal(displayLine({}), '');
  assert.equal(displayLine(null), '');
});
