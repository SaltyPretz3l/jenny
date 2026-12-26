// Owns turning a glTF into a three.js object without GLTFLoader ever fetching: the page's policy blocks
// fetch of blob: and data:, so a loader plugin replaces its buffer and image reads with bytes we hold.

import { Texture } from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

import {
  MAX_BUFFER_BYTES, MAX_TEXELS, LoadError, assertGltfLimits, assertTextureSize, imageInfo, require3d,
} from './limits.mjs';
import { classifyUri, decodeDataUri } from './uris.mjs';
import { parseGltfSource } from './gltf-source.mjs';

function createContext(resolve) {
  return { resolve, bytesLeft: MAX_BUFFER_BYTES, texelsLeft: MAX_TEXELS, failure: null, images: [], closed: false };
}

// Records a bound that was hit inside GLTFLoader, which swallows texture errors.
function refuse(context, error) {
  if (error.reason === 'too_big') context.failure = error;
  return error;
}

// The bytes a URI names, or null when it may not be followed or the caller has no such file.
async function readUri(context, uri) {
  const target = classifyUri(uri);
  if (target.kind === 'data') return decodeDataUri(uri.trim(), context.bytesLeft);
  if (target.kind !== 'relative' || typeof context.resolve !== 'function' || context.closed) return null;
  try {
    const bytes = await context.resolve(target.path);
    return ArrayBuffer.isView(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : null;
  } catch {
    return null;
  }
}

function spend(context, bytes) {
  context.bytesLeft -= bytes.byteLength;
  require3d(context.bytesLeft >= 0, 'too_big');
}

async function loadBuffer(context, source, index) {
  const definition = source.json.buffers?.[index];
  require3d(definition);
  const embedded = definition.uri === undefined && index === 0;
  const bytes = embedded ? source.bin : await readUri(context, definition.uri);
  require3d(bytes);
  spend(context, bytes);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

async function imageBytes(context, parser, definition) {
  if (definition.bufferView === undefined) {
    const bytes = await readUri(context, definition.uri);
    if (bytes) spend(context, bytes);
    return bytes;
  }
  return new Uint8Array(await parser.getDependency('bufferView', definition.bufferView));
}

// The size is read from the header so an oversized picture is never decoded, let alone uploaded.
async function loadImage(context, decodeImage, parser, definition) {
  const bytes = await imageBytes(context, parser, definition);
  const info = bytes && imageInfo(bytes);
  require3d(info);
  assertTextureSize(info);
  context.texelsLeft -= info.width * info.height;
  require3d(context.texelsLeft >= 0, 'too_big');
  const image = await decodeImage(new Blob([bytes], { type: info.mime }));
  if (context.closed) image.close?.();
  require3d(!context.closed);
  context.images.push(image);
  assertTextureSize(image);
  const texture = new Texture(image);
  texture.needsUpdate = true;
  texture.userData.mimeType = info.mime;
  return texture;
}

function localData(context, source, decodeImage) {
  return (parser) => {
    const images = new Map();
    parser.loadBuffer = (index) => loadBuffer(context, source, index).catch((error) => { throw refuse(context, error); });
    parser.loadImageSource = (index) => {
      if (images.has(index)) return images.get(index).then((texture) => texture.clone());
      const definition = source.json.images?.[index];
      const pending = Promise.resolve()
        .then(() => loadImage(context, decodeImage, parser, definition))
        .catch((error) => { throw refuse(context, error); });
      images.set(index, pending);
      return pending;
    };
    return { name: 'JENNY_local_data' };
  };
}

// Node names exactly as the file wrote them; three renames them to suit its animation paths.
function nameNodes(gltf, json) {
  gltf.scene.traverse((object) => {
    const index = gltf.parser.associations.get(object)?.nodes;
    const name = index === undefined ? '' : json.nodes[index]?.name;
    if (typeof name === 'string' && name) object.userData.jennyName = name;
  });
}

export function closeImages(images) {
  for (const image of images) image.close?.();
  images.length = 0;
}

export async function loadGltfModel(bytes, { resolve, decodeImage }) {
  const source = parseGltfSource(bytes);
  assertGltfLimits(source.json);
  const context = createContext(resolve);
  const loader = new GLTFLoader();
  loader.register(localData(context, source, decodeImage));
  try {
    const gltf = await loader.parseAsync(JSON.stringify(source.json), '');
    if (context.failure) throw context.failure;
    require3d(gltf.scene, 'empty');
    nameNodes(gltf, source.json);
    return { root: gltf.scene, animations: gltf.animations, images: context.images };
  } catch (error) {
    context.closed = true;
    closeImages(context.images);
    throw context.failure || (error instanceof LoadError ? error : new LoadError('unreadable'));
  }
}
