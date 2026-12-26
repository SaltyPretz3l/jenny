// Owns OBJ and STL: both are parsed from bytes already in hand (an OBJ's mtllib is never read) and drawn
// with one neutral grey material.

import {
  DoubleSide, Group, LineBasicMaterial, Mesh, MeshStandardMaterial, PointsMaterial,
} from 'three';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';

import { MAX_TEXT_BYTES, assertObjLimits, assertStlLimits, require3d } from './limits.mjs';

const GREY = 0x9a9a9a;

function materialFor(object) {
  const position = object.geometry.getAttribute('position');
  const colored = object.geometry.getAttribute('color')?.count === position?.count;
  const color = colored ? 0xffffff : GREY;
  if (object.isPoints) return new PointsMaterial({ color, vertexColors: colored, size: 2, sizeAttenuation: false });
  if (object.isLine) return new LineBasicMaterial({ color, vertexColors: colored });
  return new MeshStandardMaterial({ color, vertexColors: colored, roughness: 0.7, metalness: 0, side: DoubleSide });
}

// A file with no normals, or zero ones (common in STL), gets them computed.
function ensureNormals(geometry) {
  const normals = geometry.getAttribute('normal');
  let usable = Boolean(normals);
  for (let index = 0; usable && index < normals.count; index += 1) {
    usable = normals.getX(index) !== 0 || normals.getY(index) !== 0 || normals.getZ(index) !== 0;
  }
  if (usable) return;
  geometry.deleteAttribute('normal');
  geometry.computeVertexNormals();
}

export function loadObjModel(bytes) {
  require3d(bytes.byteLength <= MAX_TEXT_BYTES, 'too_big');
  const text = new TextDecoder().decode(bytes);
  assertObjLimits(text);
  const root = new OBJLoader().parse(text);
  root.traverse((object) => {
    if (object.name) object.userData.jennyName = object.name;
    if (!object.geometry) return;
    for (const old of [object.material].flat()) old.dispose();
    object.material = materialFor(object);
    if (object.isMesh) ensureNormals(object.geometry);
  });
  return { root, animations: [], images: [] };
}

export function loadStlModel(bytes) {
  assertStlLimits(bytes);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const geometry = new STLLoader().parse(copy.buffer);
  const root = new Group();
  // STL is Z-up by convention. The turn sits on the root, so picked points stay in the file's own axes.
  root.rotation.x = -Math.PI / 2;
  if (geometry.getAttribute('position')?.count) {
    ensureNormals(geometry);
    const mesh = new Mesh(geometry);
    mesh.material = materialFor(mesh);
    root.add(mesh);
  }
  return { root, animations: [], images: [] };
}
