'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { redactSensitivePatch } = require('../services/tools/sensitive-patch');

const OMITTED = '[diff omitted: credentials or key file]';
const block = (...lines) => `${lines.join('\n')}\n`;
const notes = block('diff --git a/notes.txt b/notes.txt', '--- a/notes.txt', '+++ b/notes.txt', '@@ -1 +1,2 @@', ' one', '+two');

test('a credential file loses its patch however Git names it, and its neighbours keep theirs', () => {
  const cases = {
    plain: ['diff --git a/.env b/.env', '--- a/.env', '+++ b/.env'],
    noPrefix: ['diff --git .env .env', '--- .env', '+++ .env'],
    deleted: ['diff --git a/keys/id_rsa b/keys/id_rsa', 'deleted file mode 100644', '--- a/keys/id_rsa', '+++ /dev/null'],
    renamedAway: ['diff --git a/.env b/plain.txt', 'similarity index 60%', 'rename from .env', 'rename to plain.txt', '--- a/.env', '+++ b/plain.txt'],
    folder: ['diff --git a/.ssh/config b/.ssh/config', '--- a/.ssh/config', '+++ b/.ssh/config'],
    quoted: ['diff --git "a/caf\\303\\251/.env" "b/caf\\303\\251/.env"', '--- "a/caf\\303\\251/.env"', '+++ "b/caf\\303\\251/.env"'],
    merge: ['diff --cc .env', 'index 1,2..3', '--- a/.env', '+++ b/.env'],
  };
  for (const [name, header] of Object.entries(cases)) {
    const text = redactSensitivePatch(notes + block(...header, '@@ -1 +1 @@', '-A=hush', '+A=hush2') + notes, {});
    assert.equal(text, `${notes}${header[0]}\n${OMITTED}\n${notes}`, name);
  }
});

test('ordinary files, their text and the guard switch are left alone', () => {
  const mentions = block('diff --git a/a.md b/a.md', '--- a/a.md', '+++ b/a.md', '@@ -1,2 +1 @@', '--- a/.env', ' rename from .env');
  const example = block('diff --git a/.env.example b/.env.example', '--- a/.env.example', '+++ b/.env.example', '@@ -1 +1 @@', '+A=');
  for (const text of [notes, mentions, example, '', 'not a patch']) assert.equal(redactSensitivePatch(text, {}), text);
  const env = block('diff --git a/.env b/.env', '--- a/.env', '+++ b/.env', '@@ -1 +1 @@', '+A=1');
  assert.equal(redactSensitivePatch(env, { JENNY_ENABLE_SENSITIVE_PATH_GUARD: '0' }), env);
});
