// Owns one viewer: its canvas, camera, controls and the model on show, from createModelView to dispose.

import { AnimationMixer, PerspectiveCamera, Raycaster, Scene, Vector2 } from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

import { LoadError } from './limits.mjs';
import { buildModel, disposeModel } from './model.mjs';
import { boundingSphereOf, fitClipPlanes, framingFor, needsReframe, orbitStep } from './framing.mjs';
import { createDrawScheduler } from './scheduler.mjs';
import { stageDependencies } from './stage.mjs';

const FIELD_OF_VIEW = 40;
const RESET_MS = 300;
const LOST_MS = 5000;
const ANIMATION_GAP_MS = 30; // a model that only plays its animation: about 30 a second, the GPU also runs the model
const TURN = Math.PI / 24;
const KEY_STEPS = {
  ArrowLeft: { azimuth: -TURN },
  ArrowRight: { azimuth: TURN },
  ArrowUp: { polar: -TURN },
  ArrowDown: { polar: TURN },
  '+': { scale: 1 / 1.15 },
  '=': { scale: 1 / 1.15 },
  '-': { scale: 1.15 },
  _: { scale: 1.15 },
};

const failure = (reason) => ({ ok: false, reason });
const round = (value) => Math.round(value * 1000) / 1000;
const reducedMotion = () => Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

class ModelView {
  constructor(host, { background = null, onError } = {}, overrides) {
    this.host = host;
    this.onError = onError;
    this.deps = stageDependencies(overrides);
    this.model = null;
    this.sphere = null;
    this.disposed = false;
    this.lost = false;
    this.sequence = 0;
    this.cleanups = [];
    this.scheduler = createDrawScheduler({
      requestFrame: this.deps.requestFrame,
      cancelFrame: this.deps.cancelFrame,
      canDraw: () => this.canDraw(),
      draw: (time) => this.draw(time),
    });
    this.scene = new Scene();
    this.camera = new PerspectiveCamera(FIELD_OF_VIEW, 1, 0.1, 100);
    this.canvas = host.ownerDocument.createElement('canvas');
    this.renderer = this.createRenderer();
    if (this.renderer) this.attach(background);
  }

  createRenderer() {
    try {
      return this.deps.createRenderer(this.canvas);
    } catch {
      return null;
    }
  }

  listen(target, type, handler, options) {
    target.addEventListener(type, handler, options);
    this.cleanups.push(() => target.removeEventListener(type, handler, options));
  }

  attach(background) {
    const { canvas, host } = this;
    canvas.setAttribute('tabindex', '0');
    canvas.setAttribute('role', 'img');
    // Out of the flow, so the canvas's own size can never push its host's and loop.
    Object.assign(canvas.style, { position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block' });
    if (background) canvas.style.background = background;
    if ((window.getComputedStyle(host).position || 'static') === 'static') {
      const before = host.style.position;
      host.style.position = 'relative';
      this.cleanups.push(() => { host.style.position = before; });
    }
    host.appendChild(canvas);
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = !reducedMotion();
    this.controls.addEventListener('change', () => this.scheduler.request());
    this.controls.addEventListener('start', () => { this.tween = null; });
    this.listen(canvas, 'wheel', (event) => event.preventDefault(), { passive: false });
    this.listen(canvas, 'keydown', (event) => this.onKey(event));
    this.listen(canvas, 'webglcontextlost', (event) => this.onContextLost(event));
    this.listen(canvas, 'webglcontextrestored', () => this.onContextRestored());
    if (window.ResizeObserver) {
      const observer = new window.ResizeObserver(() => this.resize());
      observer.observe(host);
      this.cleanups.push(() => observer.disconnect());
    }
    this.resize();
  }

  canDraw() {
    return Boolean(this.renderer && !this.disposed && !this.lost && this.host.clientWidth && this.host.clientHeight);
  }

  resize() {
    const { clientWidth: width, clientHeight: height } = this.host;
    if (!this.renderer || this.disposed || !width || !height) return;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    // A model loaded while the host had no size was framed for the wrong shape.
    if (this.unframed) this.frame();
    this.scheduler.request();
  }

  // One frame. The answer says whether another is needed.
  draw(time) {
    const elapsed = this.lastTime === undefined ? 0 : Math.min(Math.max(time - this.lastTime, 0) / 1000, 0.1);
    const tweening = this.stepTween(time);
    const settling = this.controls.update();
    if (this.animating && !tweening && !settling && this.lastTime !== undefined && time - this.lastTime < ANIMATION_GAP_MS) return true;
    if (this.animating) this.mixer.update(elapsed);
    if (this.sphere) fitClipPlanes(this.camera, this.sphere);
    this.renderer.render(this.scene, this.camera);
    const again = Boolean(tweening || settling || this.animating);
    this.lastTime = again ? time : undefined;
    return again;
  }

  stepTween(time) {
    const tween = this.tween;
    if (!tween) return false;
    tween.start ??= time;
    const progress = Math.min((time - tween.start) / RESET_MS, 1);
    const eased = 1 - (1 - progress) ** 3;
    this.camera.position.lerpVectors(tween.from.position, tween.to.position, eased);
    this.controls.target.lerpVectors(tween.from.target, tween.to.target, eased);
    if (progress === 1) this.tween = null;
    return progress < 1;
  }

  // Applies what damping still had to do, so it cannot drift a camera that is about to be placed.
  settleControls() {
    const damping = this.controls.enableDamping;
    this.controls.enableDamping = false;
    this.controls.update();
    this.controls.enableDamping = damping;
  }

  place({ position, target }) {
    this.camera.position.copy(position);
    this.controls.target.copy(target);
    this.controls.update();
  }

  frame() {
    this.unframed = !this.host.clientWidth || !this.host.clientHeight;
    this.settleControls();
    this.place(framingFor(this.sphere, FIELD_OF_VIEW, this.camera.aspect));
  }

  load(input) {
    if (this.disposed) return Promise.resolve(failure('superseded'));
    this.supersede?.();
    const sequence = ++this.sequence;
    if (!this.renderer || this.lost) return Promise.resolve(failure('no_gpu'));
    const superseded = new Promise((resolve) => { this.supersede = () => resolve(failure('superseded')); });
    return Promise.race([this.loadInto(input, sequence), superseded]);
  }

  async loadInto(input, sequence) {
    let model;
    try {
      model = await buildModel(input, this.deps.decodeImage);
      if (sequence !== this.sequence) {
        disposeModel(model);
        return failure('superseded');
      }
      this.show(model, String(input.name ?? ''));
      return { ok: true, triangles: model.triangles, meshes: model.meshes };
    } catch (error) {
      disposeModel(model);
      return failure(error instanceof LoadError ? error.reason : 'unreadable');
    }
  }

  // Everything that can fail happens before the old model is taken off.
  show(model, name) {
    const mixer = model.animations.length ? new AnimationMixer(model.root) : null;
    mixer?.clipAction(model.animations[0]).play();
    mixer?.update(0);
    const sphere = boundingSphereOf(model.root);
    if (!sphere) throw new LoadError('unreadable');
    this.environment ??= this.deps.createEnvironment(this.renderer);
    this.scene.environment = this.environment?.texture ?? null;
    const previous = this.sphere;
    this.dropModel();
    this.model = model;
    this.sphere = sphere;
    this.mixer = mixer;
    this.animating = Boolean(mixer) && !reducedMotion();
    this.controls.enableDamping = !reducedMotion();
    this.scene.add(model.root);
    this.canvas.setAttribute('aria-label', name);
    if (!previous || this.unframed || needsReframe(this.camera, previous, sphere)) {
      this.tween = null;
      this.frame();
    }
    this.scheduler.request();
  }

  dropModel() {
    if (!this.model) return;
    this.mixer?.stopAllAction();
    this.scene.remove(this.model.root);
    disposeModel(this.model);
    this.model = null;
  }

  resetView() {
    if (!this.model || this.disposed) return;
    this.settleControls();
    const to = framingFor(this.sphere, FIELD_OF_VIEW, this.camera.aspect);
    if (reducedMotion()) {
      this.tween = null;
      this.place(to);
    } else {
      this.tween = { from: { position: this.camera.position.clone(), target: this.controls.target.clone() }, to };
    }
    this.scheduler.request();
  }

  onKey(event) {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === '0') {
      this.resetView();
    } else if (Object.hasOwn(KEY_STEPS, event.key)) {
      this.tween = null;
      this.settleControls();
      this.place({ position: orbitStep(this.camera.position, this.controls.target, KEY_STEPS[event.key]), target: this.controls.target });
      this.scheduler.request();
    } else {
      return;
    }
    event.preventDefault();
  }

  pick(clientX, clientY) {
    const rect = this.canvas.getBoundingClientRect();
    if (!this.model || this.disposed || !rect.width || !rect.height) return null;
    const pointer = new Vector2(((clientX - rect.left) / rect.width) * 2 - 1, 1 - ((clientY - rect.top) / rect.height) * 2);
    const raycaster = new Raycaster();
    this.camera.updateMatrixWorld();
    this.model.root.updateMatrixWorld(true);
    raycaster.setFromCamera(pointer, this.camera);
    const hit = raycaster.intersectObject(this.model.root, true)[0];
    if (!hit) return null;
    let named = hit.object;
    while (named && !named.userData.jennyName) named = named.parent;
    const point = this.model.root.worldToLocal(hit.point.clone());
    return { name: named?.userData.jennyName ?? '', x: round(point.x), y: round(point.y), z: round(point.z) };
  }

  onContextLost(event) {
    event.preventDefault();
    this.lost = true;
    this.lastTime = undefined;
    this.scheduler.stop();
    clearTimeout(this.lostTimer);
    this.lostTimer = setTimeout(() => this.onError?.('no_gpu'), LOST_MS);
  }

  onContextRestored() {
    clearTimeout(this.lostTimer);
    this.lost = false;
    // The studio light lives in a render target, whose pixels went with the context.
    if (this.environment) {
      this.environment.dispose();
      this.environment = this.deps.createEnvironment(this.renderer);
      this.scene.environment = this.environment?.texture ?? null;
    }
    this.resize();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.sequence += 1;
    this.supersede?.();
    this.scheduler.dispose();
    clearTimeout(this.lostTimer);
    // Listeners come off first: forcing the context away must not look like a lost one.
    for (const cleanup of this.cleanups.splice(0)) cleanup();
    this.controls?.dispose();
    this.dropModel();
    this.environment?.dispose();
    this.renderer?.dispose();
    this.renderer?.forceContextLoss();
    this.canvas.remove();
  }
}

export function createView(host, options, overrides) {
  const view = new ModelView(host, options, overrides);
  return {
    load: (input) => view.load(input),
    resetView: () => view.resetView(),
    pick: (clientX, clientY) => view.pick(clientX, clientY),
    dispose: () => view.dispose(),
  };
}
