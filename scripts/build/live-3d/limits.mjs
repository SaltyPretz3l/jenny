// Owns the size bounds of an untrusted model file: they are checked from headers and counts before the
// geometry or a texture is allocated. No GPU and no three.js, so Node tests import it.

export const MAX_TRIANGLES = 5_000_000;
export const MAX_TEXTURE_SIDE = 8192;
export const MAX_INPUT_BYTES = 512 * 1024 * 1024;
// A text format becomes one JavaScript string, which the engine caps near 512M characters.
export const MAX_TEXT_BYTES = 256 * 1024 * 1024;
export const MAX_BUFFER_BYTES = 512 * 1024 * 1024;
// All textures of one model together: the size limit alone would let a file name hundreds of 8192 px ones.
export const MAX_TEXELS = 4 * MAX_TEXTURE_SIDE * MAX_TEXTURE_SIDE;
const MAX_ELEMENTS = MAX_TRIANGLES * 3;
const MAX_ACCESSOR_BYTES = 512 * 1024 * 1024;
const MAX_ENTRIES = 100_000;

export class LoadError extends Error {
  constructor(reason, message = reason) {
    super(message);
    this.reason = reason;
  }
}

export function require3d(condition, reason = 'unreadable') {
  if (!condition) throw new LoadError(reason);
}

const COMPONENT_BYTES = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const TYPE_SIZE = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };

function listOf(value) {
  if (value === undefined) return [];
  require3d(Array.isArray(value));
  require3d(value.length <= MAX_ENTRIES, 'too_big');
  return value;
}

// An accessor without a bufferView is zero-filled from `count` alone, so the count itself is the allocation.
function assertAccessors(accessors) {
  let total = 0;
  for (const accessor of accessors) {
    const count = accessor?.count;
    require3d(Number.isInteger(count) && count >= 0);
    require3d(count <= MAX_ELEMENTS, 'too_big');
    require3d((accessor.sparse?.count ?? 0) <= count);
    total += count * (TYPE_SIZE[accessor.type] ?? 16) * (COMPONENT_BYTES[accessor.componentType] ?? 4);
  }
  require3d(total <= MAX_ACCESSOR_BYTES, 'too_big');
}

function primitiveTriangles(primitive, accessors) {
  const mode = primitive?.mode ?? 4;
  const elements = accessors[primitive?.indices ?? primitive?.attributes?.POSITION]?.count ?? 0;
  if (mode === 4) return Math.floor(elements / 3);
  return mode === 5 || mode === 6 ? Math.max(elements - 2, 0) : 0;
}

function instancesOf(node, accessors) {
  const attributes = node.extensions?.EXT_mesh_gpu_instancing?.attributes;
  if (!attributes) return 1;
  const counts = Object.values(attributes).map((index) => accessors[index]?.count ?? 0);
  return counts.length ? Math.max(...counts) : 1;
}

export function assertGltfLimits(json) {
  const accessors = listOf(json.accessors);
  const meshes = listOf(json.meshes);
  assertAccessors(accessors);
  let triangles = 0;
  let primitives = 0;
  for (const node of listOf(json.nodes)) {
    if (node?.mesh === undefined) continue;
    const instances = instancesOf(node, accessors);
    for (const primitive of listOf(meshes[node.mesh]?.primitives)) {
      primitives += 1;
      require3d(primitives <= MAX_ENTRIES, 'too_big');
      triangles += primitiveTriangles(primitive, accessors) * instances;
    }
    require3d(triangles <= MAX_TRIANGLES, 'too_big');
  }
}

function startsAsAsciiStl(bytes) {
  for (let offset = 0; offset < 5; offset += 1) {
    if ([115, 111, 108, 105, 100].every((code, index) => bytes[offset + index] === code)) return true;
  }
  return false;
}

// The same binary-or-text decision STLLoader makes; a binary header's face count sizes its arrays.
export function assertStlLimits(bytes) {
  require3d(bytes.byteLength >= 84);
  const faces = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(80, true);
  if (84 + faces * 50 === bytes.byteLength || !startsAsAsciiStl(bytes)) {
    require3d(faces <= MAX_TRIANGLES, 'too_big');
    require3d(84 + faces * 50 <= bytes.byteLength);
    return;
  }
  require3d(bytes.byteLength <= MAX_TEXT_BYTES, 'too_big');
  let count = 0;
  const text = new TextDecoder().decode(bytes);
  for (let at = text.indexOf('endfacet'); at !== -1; at = text.indexOf('endfacet', at + 8)) count += 1;
  require3d(count <= MAX_TRIANGLES, 'too_big');
}

export function assertObjLimits(text) {
  let triangles = 0;
  const faces = /^[ \t]*f[ \t]+([^\r\n]*)/gm;
  for (let match = faces.exec(text); match; match = faces.exec(text)) {
    triangles += Math.max(match[1].trim().split(/\s+/).length - 2, 0);
    require3d(triangles <= MAX_TRIANGLES, 'too_big');
  }
}

export function assertTextureSize({ width, height }) {
  require3d(width <= MAX_TEXTURE_SIDE && height <= MAX_TEXTURE_SIDE, 'too_big');
}

const ascii = (bytes, at, length) => String.fromCharCode(...bytes.subarray(at, at + length));

function jpegSize(bytes, view) {
  let at = 2;
  while (at + 9 < bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1];
    if (marker === 0xff) { at += 1; continue; }
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { width: view.getUint16(at + 7), height: view.getUint16(at + 5) };
    }
    at += marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9) ? 2 : 2 + view.getUint16(at + 2);
  }
  return null;
}

function webpSize(bytes, view) {
  const kind = ascii(bytes, 12, 4);
  const uint24 = (at) => bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16);
  if (kind === 'VP8X') return { width: uint24(24) + 1, height: uint24(27) + 1 };
  if (kind === 'VP8 ') return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
  if (kind !== 'VP8L') return null;
  const bits = view.getUint32(21, true);
  return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
}

// An AVIF file can hold several images; the largest declared size is the one that counts.
function avifSize(bytes, view) {
  let found = null;
  const end = Math.min(bytes.length - 16, 65536);
  for (let at = 0; at < end; at += 1) {
    if (bytes[at] !== 0x69 || ascii(bytes, at, 4) !== 'ispe') continue;
    const size = { width: view.getUint32(at + 8), height: view.getUint32(at + 12) };
    if (!found || size.width * size.height > found.width * found.height) found = size;
  }
  return found;
}

const IMAGE_KINDS = [
  ['image/png', (b) => ascii(b, 1, 3) === 'PNG', (b, v) => ({ width: v.getUint32(16), height: v.getUint32(20) })],
  ['image/jpeg', (b) => b[0] === 0xff && b[1] === 0xd8, jpegSize],
  ['image/webp', (b) => ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP', webpSize],
  ['image/avif', (b) => ascii(b, 4, 4) === 'ftyp' && /^avi[fs]$/.test(ascii(b, 8, 4)), avifSize],
];

// Kind and pixel size from the header alone, before anything decodes the pixels; null when not an image we draw.
export function imageInfo(bytes) {
  const kind = IMAGE_KINDS.find(([, matches]) => matches(bytes));
  if (!kind) return null;
  try {
    const size = kind[2](bytes, new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    return size ? { mime: kind[0], ...size } : null;
  } catch {
    return null;
  }
}
