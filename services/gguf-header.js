'use strict';

const fs = require('node:fs');

const GGUF_KV_TYPES = Object.freeze({
  UINT8: 0, INT8: 1, UINT16: 2, INT16: 3, UINT32: 4, INT32: 5,
  FLOAT32: 6, BOOL: 7, STRING: 8, ARRAY: 9, UINT64: 10, INT64: 11, FLOAT64: 12,
});
const SCALARS = {
  0: [1, 'readUInt8'], 1: [1, 'readInt8'],
  2: [2, 'readUInt16LE'], 3: [2, 'readInt16LE'],
  4: [4, 'readUInt32LE'], 5: [4, 'readInt32LE'],
  6: [4, 'readFloatLE'], 7: [1, 'readUInt8'],
  10: [8, 'readBigUInt64LE'], 11: [8, 'readBigInt64LE'], 12: [8, 'readDoubleLE'],
};
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const defaultCache = new Map();
// Private mode keeps architecture lookup on the same bounded reader/parser.
const ARCHITECTURE_ONLY = Symbol('architectureOnly');
// Row 144: stop at the first tokenizer key. The general.* keys come first, and the tokenizer arrays can run
// past the read prefix of a real model.
const GENERAL_ONLY = Symbol('generalOnly');

class GgufHeaderError extends Error {
  constructor(reason, message = reason.replaceAll('_', ' ')) {
    super(message);
    this.name = 'GgufHeaderError';
    this.reason = reason;
  }
}

function readPrefix(filePath, maxBytes, fsImpl) {
  try {
    const fd = fsImpl.openSync(filePath, 'r');
    try {
      const { size } = fsImpl.fstatSync(fd);
      const buffer = Buffer.alloc(Math.min(size, maxBytes));
      let offset = 0;
      while (offset < buffer.length) {
        const count = fsImpl.readSync(fd, buffer, offset, buffer.length - offset, offset);
        if (count === 0) break;
        offset += count;
      }
      return buffer.subarray(0, offset);
    } finally {
      fsImpl.closeSync(fd);
    }
  } catch (_error) {
    throw new GgufHeaderError('unreadable', 'Cannot read GGUF header');
  }
}

function parseHeader(buffer, { maxKv, maxString, architectureOnly, generalOnly, maxTensors = 0 }) {
  let offset = 0;
  function requireBytes(count) {
    if (count > buffer.length - offset) throw new GgufHeaderError('truncated', 'Incomplete GGUF header');
  }
  function readNumber(bytes, method) {
    requireBytes(bytes);
    const result = buffer[method](offset);
    offset += bytes;
    return result;
  }
  function string(decode = true) {
    const length = readNumber(8, 'readBigUInt64LE');
    if (length > BigInt(maxString)) throw new GgufHeaderError('string_too_long');
    const bytes = Number(length);
    requireBytes(bytes);
    const result = decode ? buffer.toString('utf8', offset, offset + bytes) : null;
    offset += bytes;
    return result;
  }
  function skipArray() {
    const type = readNumber(4, 'readUInt32LE');
    const count = readNumber(8, 'readBigUInt64LE');
    if (type === GGUF_KV_TYPES.ARRAY) throw new GgufHeaderError('unsupported_nested_array');
    if (type === GGUF_KV_TYPES.STRING) {
      for (let index = 0n; index < count; index += 1n) string(false);
    } else {
      const scalar = SCALARS[type];
      if (!scalar) throw new GgufHeaderError('unknown_type');
      const bytes = count * BigInt(scalar[0]);
      if (bytes > BigInt(buffer.length - offset)) throw new GgufHeaderError('truncated');
      offset += Number(bytes);
    }
  }
  function scalar(type) {
    if (type === GGUF_KV_TYPES.STRING) return string();
    const spec = SCALARS[type];
    if (!spec) throw new GgufHeaderError('unknown_type');
    const result = readNumber(...spec);
    if (typeof result === 'bigint') {
      return result > MAX_SAFE || result < -MAX_SAFE ? result.toString() : Number(result);
    }
    return type === GGUF_KV_TYPES.BOOL ? result !== 0 : result;
  }

  requireBytes(4);
  if (!buffer.subarray(0, 4).equals(Buffer.from('GGUF'))) throw new GgufHeaderError('bad_magic');
  offset = 4;
  const version = readNumber(4, 'readUInt32LE');
  if (version !== 2 && version !== 3) throw new GgufHeaderError('unsupported_version');
  const tensorCount = readNumber(8, 'readBigUInt64LE');
  const count = readNumber(8, 'readBigUInt64LE');
  if (count > BigInt(maxKv)) throw new GgufHeaderError('too_many_kv');
  const kv = {};
  for (let index = 0; index < Number(count); index += 1) {
    const key = string();
    if (generalOnly && key.startsWith('tokenizer.')) break;
    const type = readNumber(4, 'readUInt32LE');
    if (type === GGUF_KV_TYPES.ARRAY) skipArray();
    else Object.defineProperty(kv, key, { value: scalar(type), enumerable: true, writable: true, configurable: true });
    if (architectureOnly && key === 'general.architecture') break;
  }
  // The tensor names, only when asked for and only for a file with few tensors.
  let tensorNames = null;
  if (maxTensors > 0 && tensorCount <= BigInt(maxTensors)) {
    tensorNames = [];
    for (let index = 0; index < Number(tensorCount); index += 1) {
      const name = string();
      const dimensions = readNumber(4, 'readUInt32LE');
      if (dimensions > 8) throw new GgufHeaderError('bad_tensor_info');
      requireBytes(dimensions * 8 + 12);
      offset += dimensions * 8 + 12;
      tensorNames.push(name);
    }
  }
  return {
    version, architecture: typeof kv['general.architecture'] === 'string' ? kv['general.architecture'] : null, kv,
    ...(maxTensors > 0 ? { tensorNames } : {}),
  };
}

function readGgufHeader(filePath, options = {}) {
  const { maxBytes = 4 * 1024 * 1024, maxKv = 4096, maxString = 65536, fsImpl = fs } = options;
  if (![maxBytes, maxKv, maxString].every((limit) => Number.isSafeInteger(limit) && limit >= 0)) {
    throw new GgufHeaderError('invalid_limits');
  }
  return parseHeader(readPrefix(filePath, maxBytes, fsImpl), {
    maxKv, maxString, architectureOnly: options[ARCHITECTURE_ONLY] === true, generalOnly: options[GENERAL_ONLY] === true,
    maxTensors: Number.isSafeInteger(options.maxTensors) && options.maxTensors > 0 ? options.maxTensors : 0,
  });
}

// The tensor names of a small GGUF file (a later shard of a split model), or
// null when the file has more than `maxTensors`, a long header, or cannot be read.
function readGgufTensorNames(filePath, { fsImpl = fs, maxBytes = 65536, maxTensors = 16 } = {}) {
  try {
    return readGgufHeader(filePath, { fsImpl, maxBytes, maxKv: 64, maxTensors }).tensorNames;
  } catch (_error) {
    return null;
  }
}

// Row 205 C3: the same parser over bytes already in memory (a Range read of a
// remote file). Same limits and options as readGgufHeader, without maxBytes or fsImpl.
function parseGgufHeaderBuffer(buffer, options = {}) {
  const { maxKv = 4096, maxString = 65536 } = options;
  if (![maxKv, maxString].every((limit) => Number.isSafeInteger(limit) && limit >= 0)) {
    throw new GgufHeaderError('invalid_limits');
  }
  if (!(buffer instanceof Uint8Array)) throw new GgufHeaderError('unreadable', 'Cannot read GGUF header');
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  return parseHeader(bytes, {
    maxKv, maxString, architectureOnly: options[ARCHITECTURE_ONLY] === true, generalOnly: options[GENERAL_ONLY] === true,
    maxTensors: Number.isSafeInteger(options.maxTensors) && options.maxTensors > 0 ? options.maxTensors : 0,
  });
}

// readGgufTensorNames over bytes in memory: the names, or null.
function parseGgufTensorNamesBuffer(buffer, { maxTensors = 16 } = {}) {
  try {
    return parseGgufHeaderBuffer(buffer, { maxKv: 64, maxTensors }).tensorNames;
  } catch (_error) {
    return null;
  }
}

// What the first-load choice asks of a header: the trained window (`<architecture>.context_length`, 0 when
// absent) and the size class (`general.size_label`, "35B-A3B"; '' when absent).
function ggufHeaderFacts(header) {
  const length = header?.architecture ? header.kv?.[`${header.architecture}.context_length`] : 0;
  const label = header?.kv?.['general.size_label'];
  return {
    trainedContext: Number.isSafeInteger(length) && length > 0 ? length : 0,
    sizeLabel: typeof label === 'string' && label.length <= 32 ? label.trim() : '',
  };
}

const FACTS_CACHE_MAX = 512;
const FACTS_PREFIX_BYTES = 1024 * 1024;

// One bounded read of a file's header prefix gives both the architecture (the scan's diffusion filter) and
// the first-load facts, cached by path with size and mtime (a bounded first-in-first-out map). `readable` is
// false when the general keys could not be parsed: the architecture may still be known from the first key.
// An unreadable header is remembered for the same size and mtime. Throws only when the file cannot be stat-ed.
function readGgufFacts(filePath, { fsImpl = fs, cache = defaultCache } = {}) {
  const { size, mtimeMs } = fsImpl.statSync(filePath);
  const previous = cache.get(filePath);
  if (previous && previous.size === size && previous.mtimeMs === mtimeMs) return previous.facts;
  let facts = { architecture: null, trainedContext: 0, sizeLabel: '', readable: false };
  let buffer;
  try {
    buffer = readPrefix(filePath, FACTS_PREFIX_BYTES, fsImpl);
  } catch (_error) {
    return facts; // busy or locked now: not remembered, the next call reads again
  }
  try {
    let header = null;
    try {
      header = parseGgufHeaderBuffer(buffer, { [GENERAL_ONLY]: true });
    } catch (_error) { /* the architecture alone may still be readable */ }
    let architecture = header?.architecture ?? null;
    if (!architecture) {
      try {
        architecture = parseGgufHeaderBuffer(buffer, { [ARCHITECTURE_ONLY]: true }).architecture;
      } catch (_error) { /* Unreadable or unsupported headers have no architecture. */ }
    }
    facts = { architecture, ...(header ? ggufHeaderFacts(header) : { trainedContext: 0, sizeLabel: '' }), readable: Boolean(header) };
  } catch (_error) { /* unreadable: no facts */ }
  cache.delete(filePath);
  cache.set(filePath, { size, mtimeMs, facts });
  while (cache.size > FACTS_CACHE_MAX) cache.delete(cache.keys().next().value);
  return facts;
}

function readGgufArchitecture(filePath, options = {}) {
  try {
    return readGgufFacts(filePath, options).architecture;
  } catch (_error) {
    return null;
  }
}

module.exports = {
  GgufHeaderError, readGgufHeader, readGgufArchitecture, readGgufFacts, ggufHeaderFacts, readGgufTensorNames,
  GGUF_KV_TYPES, GENERAL_ONLY, parseGgufHeaderBuffer, parseGgufTensorNamesBuffer,
};
