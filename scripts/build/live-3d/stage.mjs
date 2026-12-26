// Owns what needs a GPU: the renderer, the studio light made in code, image decoding and the frame clock.
// Each is replaceable so Node tests can run the viewer without one.

import { NeutralToneMapping, PMREMGenerator, WebGLRenderer } from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';

function createRenderer(canvas) {
  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true });
  renderer.toneMapping = NeutralToneMapping;
  return renderer;
}

function createEnvironment(renderer) {
  const generator = new PMREMGenerator(renderer);
  const room = new RoomEnvironment();
  const target = generator.fromScene(room, 0.04);
  room.dispose();
  generator.dispose();
  return target;
}

// createImageBitmap reads a Blob without a request; an <img> on a blob: URL is the fallback the page allows.
function decodeImage(blob) {
  if (typeof createImageBitmap === 'function') {
    return createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
  }
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const image = new Image();
    const settle = (run, value) => { URL.revokeObjectURL(url); run(value); };
    image.onload = () => settle(resolve, image);
    image.onerror = () => settle(reject, new Error('image decode failed'));
    image.src = url;
  });
}

export function stageDependencies(overrides = {}) {
  return {
    createRenderer,
    createEnvironment,
    decodeImage,
    requestFrame: (run) => window.requestAnimationFrame(run),
    cancelFrame: (handle) => window.cancelAnimationFrame(handle),
    ...overrides,
  };
}
