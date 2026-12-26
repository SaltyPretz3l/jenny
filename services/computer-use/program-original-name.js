'use strict';

/* services/computer-use/program-original-name.js: the name a program file was built with (row 196, JB-574).
 *
 * A copy of cmd.exe saved as notes.exe still says `Cmd.Exe` in its version resource. program-rules.js asks for
 * that name so a renamed copy of a listed program or a Windows tool is judged as what it is. Every read is bounded, nothing is run,
 * and the answer is kept until the file changes. A file that says nothing answers ''. */

const fs = require('node:fs');

const RT_VERSION = 16;
const MAX_SECTIONS = 96;
const MAX_ENTRIES = 4096;
const MAX_VERSION_BYTES = 64 * 1024;
const MAX_NAME_CHARS = 260;
const MAX_CACHED = 256;
const KEY = Buffer.from('OriginalFilename\0', 'utf16le');

function readAt(fd, position, length) {
  const buffer = Buffer.alloc(length);
  const read = fs.readSync(fd, buffer, 0, length, position);
  return buffer.subarray(0, read);
}

/** { rva, sections } of the resource directory, or null for a file without one. */
function resourceDirectory(fd) {
  const dos = readAt(fd, 0, 64);
  if (dos.length < 64 || dos.readUInt16LE(0) !== 0x5a4d) return null;
  const at = dos.readUInt32LE(60);
  const head = readAt(fd, at, 24);
  if (head.length < 24 || head.readUInt32LE(0) !== 0x4550) return null;
  const optional = readAt(fd, at + 24, head.readUInt16LE(20));
  const directories = optional.readUInt16LE(0) === 0x20b ? 112 : 96;
  const rva = optional.readUInt32LE(directories + 16); // the third entry: resources
  if (!rva) return null;
  const count = Math.min(head.readUInt16LE(6), MAX_SECTIONS);
  const table = readAt(fd, at + 24 + optional.length, count * 40);
  const sections = [];
  for (let row = 0; row + 40 <= table.length; row += 40) {
    sections.push({ from: table.readUInt32LE(row + 12), size: table.readUInt32LE(row + 16), file: table.readUInt32LE(row + 20) });
  }
  return { rva, sections };
}

function fileOffset(sections, rva) {
  const section = sections.find((item) => rva >= item.from && rva < item.from + item.size);
  if (!section) throw new RangeError('address outside the file');
  return section.file + (rva - section.from);
}

/** The offset an entry of one resource directory points to: the entry with this id, or the first one. */
function childOf(fd, directory, id) {
  const head = readAt(fd, directory, 16);
  const count = Math.min(head.readUInt16LE(12) + head.readUInt16LE(14), MAX_ENTRIES);
  const rows = readAt(fd, directory + 16, count * 8);
  for (let row = 0; row + 8 <= rows.length; row += 8) {
    if (id === undefined || rows.readUInt32LE(row) === id) return rows.readUInt32LE(row + 4) & 0x7fffffff;
  }
  return null;
}

function versionBlock(fd) {
  const resources = resourceDirectory(fd);
  if (!resources) return null;
  const base = fileOffset(resources.sections, resources.rva);
  let at = 0;
  for (const id of [RT_VERSION, undefined, undefined]) { // type, name, language
    at = childOf(fd, base + at, id);
    if (at === null) return null;
  }
  const data = readAt(fd, base + at, 8);
  return readAt(fd, fileOffset(resources.sections, data.readUInt32LE(0)), Math.min(data.readUInt32LE(4), MAX_VERSION_BYTES));
}

function originalNameIn(block) {
  const key = block ? block.indexOf(KEY) : -1;
  if (key < 0) return '';
  const start = (key + KEY.length + 3) & ~3; // the value starts on a 4-byte boundary
  const text = block.toString('utf16le', start, start + MAX_NAME_CHARS * 2);
  const name = text.split('\0')[0].trim().toLowerCase();
  return name.endsWith('.mui') ? name.slice(0, -4) : name;
}

const cache = new Map();

/** The lower-case OriginalFilename of a program file without `.mui`, or '' when it says none or cannot be read. */
function programOriginalName(programPath) {
  let fd;
  try {
    const stat = fs.statSync(programPath);
    if (!stat.isFile()) return '';
    const stamp = `${stat.size}:${stat.mtimeMs}`;
    const known = cache.get(programPath);
    if (known?.stamp === stamp) return known.name;
    fd = fs.openSync(programPath, 'r');
    let name = '';
    try { name = originalNameIn(versionBlock(fd)); } catch (_error) { /* a file Windows would not read either */ }
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value);
    cache.set(programPath, { stamp, name });
    return name;
  } catch (_error) {
    return '';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

module.exports = { programOriginalName };
