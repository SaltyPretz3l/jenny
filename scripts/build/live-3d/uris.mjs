// Owns what a URI inside a model file may reach: data: URIs decoded here and relative paths handed to the
// caller's resolve(). Nothing else is ever requested.

import { LoadError, require3d } from './limits.mjs';

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const ROOTED = /^[\\/]/;
const BLOCKED = Object.freeze({ kind: 'blocked' });

function isAbsolute(value) {
  return SCHEME.test(value) || ROOTED.test(value) || value.includes('\0');
}

export function classifyUri(uri) {
  if (typeof uri !== 'string') return BLOCKED;
  const trimmed = uri.trim();
  if (/^data:/i.test(trimmed)) return { kind: 'data' };
  if (!trimmed || isAbsolute(trimmed)) return BLOCKED;
  let decoded = trimmed;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    // A stray % is part of the file name.
  }
  if (isAbsolute(decoded)) return BLOCKED;
  return { kind: 'relative', path: decoded.replace(/\\/g, '/').replace(/^(\.\/)+/, '') };
}

export function decodeDataUri(uri, maxBytes) {
  const comma = uri.indexOf(',');
  require3d(comma !== -1);
  const base64 = /;\s*base64\s*$/i.test(uri.slice(0, comma));
  const payload = uri.slice(comma + 1);
  // The shortest possible decoding of the payload; refuse before building it.
  require3d(Math.floor(payload.length / (base64 ? 2 : 3)) <= maxBytes, 'too_big');
  let text;
  try {
    text = base64
      ? atob(decodeURIComponent(payload))
      : payload.replace(/%([0-9a-f]{2})/gi, (_all, hex) => String.fromCharCode(parseInt(hex, 16)));
  } catch {
    throw new LoadError('unreadable');
  }
  require3d(text.length <= maxBytes, 'too_big');
  const bytes = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index += 1) bytes[index] = text.charCodeAt(index);
  return bytes;
}
