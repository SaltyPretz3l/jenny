// Owns reading a .glb or .gltf file into its JSON and binary chunk, refusing the compressions this viewer
// has no decoder for. Buffers and images are not touched here.

import { LoadError, MAX_TEXT_BYTES, require3d } from './limits.mjs';

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;
const DRACO = 'KHR_draco_mesh_compression';
const COMPRESSED = [DRACO, 'EXT_meshopt_compression', 'KHR_meshopt_compression', 'KHR_texture_basisu'];

function splitGlb(bytes, view) {
  require3d(view.byteLength >= 20 && view.getUint32(4, true) === 2);
  const length = Math.min(view.getUint32(8, true), bytes.byteLength);
  let text = null;
  let bin = null;
  for (let at = 12; at + 8 <= length;) {
    const size = view.getUint32(at, true);
    const type = view.getUint32(at + 4, true);
    require3d(size <= length - at - 8);
    const chunk = bytes.subarray(at + 8, at + 8 + size);
    if (type === CHUNK_JSON) text = chunk;
    else if (type === CHUNK_BIN) bin = chunk;
    at += 8 + size;
  }
  require3d(text);
  return { text, bin };
}

export function parseGltfSource(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const binary = bytes.byteLength >= 4 && view.getUint32(0, true) === GLB_MAGIC;
  const { text, bin } = binary ? splitGlb(bytes, view) : { text: bytes, bin: null };
  require3d(text.byteLength <= MAX_TEXT_BYTES, 'too_big');
  let json;
  try {
    json = JSON.parse(new TextDecoder().decode(text));
  } catch {
    throw new LoadError('unreadable');
  }
  require3d(json && typeof json === 'object' && !Array.isArray(json));
  const required = Array.isArray(json.extensionsRequired) ? json.extensionsRequired : [];
  require3d(!required.some((name) => COMPRESSED.includes(name)), 'compressed');
  // GLTFLoader throws on Draco without a decoder even when the file carries the plain data beside it.
  if (Array.isArray(json.extensionsUsed)) json.extensionsUsed = json.extensionsUsed.filter((name) => name !== DRACO);
  return { json, bin };
}
