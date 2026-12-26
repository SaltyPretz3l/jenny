// Owns one loaded model: picking the parser for its format, counting what can be drawn, and freeing it.

import { MAX_INPUT_BYTES, MAX_TRIANGLES, require3d } from './limits.mjs';
import { closeImages, loadGltfModel } from './gltf-model.mjs';
import { loadObjModel, loadStlModel } from './mesh-model.mjs';

const PARSERS = { glb: loadGltfModel, gltf: loadGltfModel, obj: loadObjModel, stl: loadStlModel };

function countDrawable(root) {
  let triangles = 0;
  let meshes = 0;
  root.traverse((object) => {
    const geometry = object.geometry;
    const vertices = geometry?.getAttribute('position')?.count ?? 0;
    if (!vertices) return;
    meshes += 1;
    if (!object.isMesh) return;
    const elements = geometry.index ? geometry.index.count : vertices;
    triangles += Math.floor(elements / 3) * (object.isInstancedMesh ? object.count : 1);
  });
  return { triangles, meshes };
}

function disposeMaterial(material) {
  if (!material) return;
  for (const value of Object.values(material)) {
    if (value?.isTexture) value.dispose();
  }
  material.dispose();
}

export function disposeModel(model) {
  if (!model) return;
  model.root.traverse((object) => {
    object.geometry?.dispose();
    object.skeleton?.dispose();
    for (const material of [object.material].flat()) disposeMaterial(material);
    if (object.isInstancedMesh) object.dispose();
  });
  closeImages(model.images);
}

export async function buildModel(input, decodeImage) {
  const parse = PARSERS[input?.format];
  const source = input?.bytes;
  require3d(parse && ArrayBuffer.isView(source));
  require3d(source.byteLength <= MAX_INPUT_BYTES, 'too_big');
  const bytes = new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  const model = await parse(bytes, { resolve: input.resolve, decodeImage });
  try {
    const counts = countDrawable(model.root);
    require3d(counts.meshes > 0, 'empty');
    require3d(counts.triangles <= MAX_TRIANGLES, 'too_big');
    return Object.assign(model, counts);
  } catch (error) {
    disposeModel(model);
    throw error;
  }
}
