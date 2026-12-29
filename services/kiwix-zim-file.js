'use strict';

// The checks on the Wikipedia file the owner chose (row 288), made when it is chosen and before every
// start: a plain local `.zim` file reached through no link, network share or device path, that starts
// with the ZIM format's own mark. What the file is about is read later, from kiwix-serve.

const fs = require('node:fs');
const path = require('node:path');
const { inspectExternalTargetAsync } = require('./tools/file-access-target');

const ZIM_MAGIC = 0x044d495a;
// kiwix-serve gets the bare name and uses it in addresses: no accents, no spaces, nothing that reads as an option.
const ZIM_NAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,195}\.zim$/i;

async function readMagic(filePath, fsPromises) {
  const handle = await fsPromises.open(filePath, 'r');
  try {
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(4), 0, 4, 0);
    return bytesRead === 4 ? buffer.readUInt32LE(0) : 0;
  } finally {
    await handle.close();
  }
}

// { ok: true, path } with the real path, or { ok: false, reason }.
async function inspectZimFile(zimPath, { fsPromises = fs.promises, inspectTarget = inspectExternalTargetAsync, ...options } = {}) {
  if (typeof zimPath !== 'string' || !/\.zim$/iu.test(zimPath)) return { ok: false, reason: 'not_zim' };
  if (!ZIM_NAME_PATTERN.test(path.basename(zimPath))) return { ok: false, reason: 'name_unsupported' };
  const target = await inspectTarget(zimPath, { ...options, kind: 'file' });
  if (!target.ok) return { ok: false, reason: target.reason };
  try {
    return await readMagic(target.path, fsPromises) === ZIM_MAGIC ? target : { ok: false, reason: 'not_zim' };
  } catch (_error) {
    return { ok: false, reason: 'unreadable' };
  }
}

module.exports = { ZIM_NAME_PATTERN, inspectZimFile };
