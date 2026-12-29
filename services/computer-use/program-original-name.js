'use strict';

/* services/computer-use/program-original-name.js: the name a program file was built with (row 196, JB-574).
 *
 * A copy of cmd.exe saved as notes.exe still says `Cmd.Exe` in its version resource. program-rules.js asks for
 * that name so a renamed copy of a listed program or a Windows tool is judged as what it is. Every read is bounded, nothing is run,
 * and the answer is kept until the file changes. A file that says nothing answers ''.
 *
 * Installer kits often leave that name out, so a file built by one of them answers CARRIER_NAME whatever it says
 * (JB-630). A kit is known by its manifest or version text, by a section of its own, by the archive behind the program,
 * which need not start at once, or by words in the program (JB-654). A plain zip behind a program is no sign: games and
 * Java programs are made that way too. */

const fs = require('node:fs');

const RT_VERSION = 16;
const RT_MANIFEST = 24;
const CARRIER_NAME = 'installer.exe'; // program-rules.js reads it as any installer
const CARRIER_MANIFEST = /Nullsoft\.NSIS|JR\.Inno\.Setup|7-?Zip\.7zS|WinRAR SFX|WExtract|InstallShield|InstallAware/i;
const CARRIER_VERSION = /InstallShield|InstallAware|Setup Factory|installer database contains|Advanced Installer|WinZip Self-Extractor/i;
const CARRIER_SECTIONS = new Set(['.wixburn', '_winzip_']);
// Squirrel's setup program, and the zip kits, by what they say.
const CARRIER_WORDS = ['UnZipSFX', 'PKSFX', 'WinZip Self-Extractor'].map((text) => Buffer.from(text, 'latin1'))
  .concat(Buffer.from('SquirrelTemp', 'utf16le'));
const CARRIER_ARCHIVES = [';!@Install@!UTF-8', '7z\xbc\xaf\x27\x1c', 'Rar!\x1a\x07', 'ISSetupStream', 'InstallShield',
  '\xe0\xe1\xe2\xe3\xe4\xe5\xe6\xe7', '\xe0\xe0\xe1\xe1\xe2\xe2\xe3\xe3\xe4\xe4\xe5\xe5\xe6\xe6\xe7\xe7'].map((text) => Buffer.from(text, 'latin1'));
// Advanced Installer and the Qt Installer Framework, near the end of the file.
const CARRIER_ENDINGS = [Buffer.from('ADVINSTSFX', 'latin1'), Buffer.from('f868d6991c0a63c2', 'hex')];
const MAX_SCAN_BYTES = 8 * 1024 * 1024;
const MAX_BEHIND_BYTES = 128 * 1024 * 1024; // an archive may start far behind the program (JB-695)
const MAX_ENDING_BYTES = 64 * 1024; // a signature may follow it
const MAX_SECTIONS = 96;
const MAX_ENTRIES = 4096;
const MAX_RESOURCE_BYTES = 64 * 1024;
const MAX_NAME_CHARS = 260;
const MAX_CACHED = 256;
const KEY = Buffer.from('OriginalFilename\0', 'utf16le');

function readAt(fd, position, length) {
  const buffer = Buffer.alloc(length);
  const read = fs.readSync(fd, buffer, 0, length, position);
  return buffer.subarray(0, read);
}

const eitherWay = (text) => [Buffer.from(text, 'latin1'), Buffer.from(text, 'utf16le')];
// BitRock InstallBuilder, Clickteam Install Creator, Wise and Smart Install Maker name themselves (JB-668).
const KIT_WORDS = ['InstallBuilder', 'Install Creator', 'Wise Installation', 'Smart Install Maker'].flatMap(eitherWay);
// install4j makes the starters of ordinary Java programs too: only an installer carries its files behind it.
const CARRIER_WORDS_WITH_FILES = eitherWay('install4j');
const MIN_CARRIED_BYTES = 1024 * 1024;

/** { rva, sections, end } of a program: where its resources are (0 for none) and where it ends; null for another file. */
function programImage(fd) {
  const dos = readAt(fd, 0, 64);
  if (dos.length < 64 || dos.readUInt16LE(0) !== 0x5a4d) return null;
  const at = dos.readUInt32LE(60);
  const head = readAt(fd, at, 24);
  if (head.length < 24 || head.readUInt32LE(0) !== 0x4550) return null;
  const optional = readAt(fd, at + 24, head.readUInt16LE(20));
  const directories = optional.readUInt16LE(0) === 0x20b ? 112 : 96;
  const rva = optional.readUInt32LE(directories + 16); // the third entry: resources
  const count = Math.min(head.readUInt16LE(6), MAX_SECTIONS);
  const table = readAt(fd, at + 24 + optional.length, count * 40);
  const sections = [];
  for (let row = 0; row + 40 <= table.length; row += 40) {
    sections.push({ name: table.toString('latin1', row, row + 8), from: table.readUInt32LE(row + 12),
      size: table.readUInt32LE(row + 16), file: table.readUInt32LE(row + 20) });
  }
  return { rva, sections, end: Math.max(0, ...sections.map((item) => item.file + item.size)) };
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

/** The first resource of a type, or null. */
function resourceBlock(fd, resources, type) {
  if (!resources?.rva) return null;
  const base = fileOffset(resources.sections, resources.rva);
  let at = 0;
  for (const id of [type, undefined, undefined]) { // type, name, language
    at = childOf(fd, base + at, id);
    if (at === null) return null;
  }
  const data = readAt(fd, base + at, 8);
  return readAt(fd, fileOffset(resources.sections, data.readUInt32LE(0)), Math.min(data.readUInt32LE(4), MAX_RESOURCE_BYTES));
}

function originalNameIn(block) {
  const key = block ? block.indexOf(KEY) : -1;
  if (key < 0) return '';
  const start = (key + KEY.length + 3) & ~3; // the value starts on a 4-byte boundary
  const text = block.toString('utf16le', start, start + MAX_NAME_CHARS * 2);
  const name = text.split('\0')[0].trim().toLowerCase();
  return name.endsWith('.mui') ? name.slice(0, -4) : name;
}

const orElse = (fallback, read) => { try { return read(); } catch (_error) { return fallback; } }; // a file Windows would not read either

/** Whether an installer's archive starts anywhere in the first part of what is behind the program. */
function carriesArchive(fd, from, size) {
  const until = Math.min(size, from + MAX_BEHIND_BYTES);
  const overlap = Math.max(...CARRIER_ARCHIVES.map((mark) => mark.length)) - 1;
  const buffer = Buffer.allocUnsafe(Math.min(MAX_SCAN_BYTES + overlap, size - from));
  for (let at = from; at < until; at += MAX_SCAN_BYTES) {
    const part = buffer.subarray(0, fs.readSync(fd, buffer, 0, Math.min(buffer.length, size - at), at));
    if (CARRIER_ARCHIVES.some((mark) => part.includes(mark))) return true;
  }
  return false;
}

function isCarrier(fd, image) {
  if (!image) return false;
  if (image.sections.some(({ name }) => CARRIER_SECTIONS.has(name))) return true;
  const read = (position, length) => orElse(Buffer.alloc(0), () => readAt(fd, position, length));
  const textOf = (type, encoding) => orElse(null, () => resourceBlock(fd, image, type))?.toString(encoding) || '';
  const size = orElse(0, () => fs.fstatSync(fd).size);
  if (size > image.end) {
    if (orElse(false, () => carriesArchive(fd, image.end, size))) return true;
    const ending = read(Math.max(image.end, size - MAX_ENDING_BYTES), MAX_ENDING_BYTES);
    if (CARRIER_ENDINGS.some((mark) => ending.includes(mark))) return true;
  }
  if (CARRIER_MANIFEST.test(textOf(RT_MANIFEST, 'latin1')) || CARRIER_VERSION.test(textOf(RT_VERSION, 'utf16le'))) return true;
  const program = read(0, Math.min(image.end, MAX_SCAN_BYTES));
  const words = [...CARRIER_WORDS, ...KIT_WORDS, ...(size - image.end >= MIN_CARRIED_BYTES ? CARRIER_WORDS_WITH_FILES : [])];
  return words.some((word) => program.includes(word));
}

function nameOf(fd) {
  const image = orElse(null, () => programImage(fd));
  return isCarrier(fd, image) ? CARRIER_NAME : orElse('', () => originalNameIn(resourceBlock(fd, image, RT_VERSION)));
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
    const name = nameOf(fd);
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
