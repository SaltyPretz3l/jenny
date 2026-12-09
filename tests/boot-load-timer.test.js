'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { installBootLoadTimer } = require('../services/main/boot-load-timer');

const ROOT = path.resolve(path.sep, 'app');
const inRoot = (...parts) => path.join(ROOT, ...parts);

// A loader shaped like Node's: resolve, then the extension handler, which reads
// and (for .js) calls _compile, which runs the module and loads its children.
// Every hook is looked up at call time, as the real loader does.
function createFakeLoader() {
  let nowMs = 0;
  const tick = (ms) => { nowMs += ms; };
  function Module(spec) { this.spec = spec; }
  function load(spec) {
    Module._resolveFilename(spec.file);
    const module = new Module(spec);
    Module._extensions[path.extname(spec.file)].call(null, module, spec.file);
    return module;
  }
  Module._resolveFilename = function resolve(request) { tick(1); return request; };
  Module._extensions = {
    '.js': function loadJs(module, filename) { tick(module.spec.read ?? 0); module._compile('', filename); },
    '.json': function loadJson(module) { tick(module.spec.read ?? 0); },
  };
  Module.prototype._compile = function compile() {
    tick(this.spec.run ?? 0);
    if (this.spec.throws) throw new Error(this.spec.throws);
    for (const child of this.spec.children || []) load(child);
  };
  return { Module, load, now: () => nowMs };
}

function install(loader, options = {}) {
  return installBootLoadTimer({ Module: loader.Module, now: loader.now, env: {}, rootDir: ROOT, ...options });
}

test('a load is split into resolve, read and run, and a parent is not charged for its children', () => {
  const loader = createFakeLoader();
  const timer = install(loader);
  assert.equal(timer.active, true);
  loader.load({ file: inRoot('a.js'), read: 2, run: 5, children: [
    { file: inRoot('services', 'b.js'), read: 4, run: 1 },
    { file: inRoot('c.json'), read: 3 },
  ] });
  const report = timer.finish();
  assert.deepEqual(report.phases, { top_level: { wallMs: 18, modules: 3, resolveMs: 3, readMs: 9, runMs: 6 } });
  assert.deepEqual(report.slowest, [
    { file: 'a.js', readMs: 2, runMs: 5 },
    { file: 'services/b.js', readMs: 4, runMs: 1 },
    { file: 'c.json', readMs: 3, runMs: 0 },
  ]);
});

test('mark starts a new phase and returns the wall-clock time', () => {
  const loader = createFakeLoader();
  const timer = install(loader);
  loader.load({ file: inRoot('a.js'), read: 1, run: 1 });
  const before = Date.now();
  const markedAt = timer.mark('post_window');
  assert.ok(markedAt >= before && markedAt <= Date.now());
  loader.load({ file: inRoot('b.js'), read: 10, run: 20 });
  loader.load({ file: inRoot('c.js'), read: 10, run: 20 });
  const { phases } = timer.finish();
  assert.deepEqual(Object.keys(phases), ['top_level', 'post_window']);
  assert.deepEqual(phases.top_level, { wallMs: 3, modules: 1, resolveMs: 1, readMs: 1, runMs: 1 });
  assert.deepEqual(phases.post_window, { wallMs: 62, modules: 2, resolveMs: 2, readMs: 20, runMs: 40 });
});

test('only the five costliest files are named, and a file outside the app is named by basename', () => {
  const loader = createFakeLoader();
  const timer = install(loader);
  for (let index = 1; index <= 7; index += 1) loader.load({ file: inRoot(`m${index}.js`), read: index, run: 0 });
  loader.load({ file: path.resolve(path.sep, 'elsewhere', 'private', 'outside.js'), read: 50, run: 0 });
  const { slowest } = timer.finish();
  assert.deepEqual(slowest.map((entry) => entry.file), ['outside.js', 'm7.js', 'm6.js', 'm5.js', 'm4.js']);
});

test('a module that throws is still measured and does not skew the next one', () => {
  const loader = createFakeLoader();
  const timer = install(loader);
  assert.throws(() => loader.load({ file: inRoot('bad.js'), read: 1, run: 2, throws: 'boom' }), /boom/);
  loader.load({ file: inRoot('good.js'), read: 3, run: 4 });
  const { phases, slowest } = timer.finish();
  assert.deepEqual(phases.top_level, { wallMs: 12, modules: 2, resolveMs: 2, readMs: 4, runMs: 6 });
  assert.deepEqual(slowest[0], { file: 'good.js', readMs: 3, runMs: 4 });
});

test('finish puts the loader hooks back, is idempotent, and later loads are not counted', () => {
  const loader = createFakeLoader();
  const originals = [loader.Module._resolveFilename, loader.Module._extensions['.js'], loader.Module._extensions['.json'], loader.Module.prototype._compile];
  const timer = install(loader);
  assert.notEqual(loader.Module._extensions['.js'], originals[1]);
  loader.load({ file: inRoot('a.js'), read: 1, run: 1 });
  const first = timer.finish();
  assert.deepEqual([loader.Module._resolveFilename, loader.Module._extensions['.js'], loader.Module._extensions['.json'], loader.Module.prototype._compile], originals);
  loader.load({ file: inRoot('late.js'), read: 9, run: 9 });
  timer.mark('ignored');
  assert.equal(timer.finish(), first);
  assert.deepEqual(Object.keys(first.phases), ['top_level']);
  assert.equal(first.phases.top_level.modules, 1);
});

test('a hook someone else wrapped later is left alone and still passes through', () => {
  const loader = createFakeLoader();
  const timer = install(loader);
  const timedResolve = loader.Module._resolveFilename;
  const calls = [];
  loader.Module._resolveFilename = function later(...args) { calls.push(args[0]); return timedResolve.apply(this, args); };
  const laterWrapper = loader.Module._resolveFilename;
  const report = timer.finish();
  assert.equal(loader.Module._resolveFilename, laterWrapper);
  loader.load({ file: inRoot('after.js'), read: 1, run: 1 });
  assert.deepEqual(calls, [inRoot('after.js')]);
  assert.equal(report.phases.top_level.modules, 0);
});

test('the timer stays off when disabled, switched off by the environment, or the loader hooks are missing', () => {
  for (const options of [{ enabled: false }, { env: { JENNY_ENABLE_BOOT_LOAD_TIMER: '0' } }]) {
    const loader = createFakeLoader();
    const original = loader.Module._extensions['.js'];
    const timer = install(loader, options);
    assert.equal(timer.active, false);
    assert.equal(loader.Module._extensions['.js'], original);
    assert.equal(typeof timer.mark('x'), 'number');
    assert.equal(timer.finish(), null);
  }
  assert.equal(installBootLoadTimer({ Module: {}, env: {} }).active, false);
  assert.equal(installBootLoadTimer({ Module: { _extensions: {}, _resolveFilename() {} }, env: {} }).active, false);
});

test('on the real loader it counts each file once and leaves require working', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-boot-load-timer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'a.js'), "module.exports = { b: require('./b'), c: require('./c.json'), again: require('./b') };\n");
  fs.writeFileSync(path.join(dir, 'b.js'), "module.exports = 'b';\n");
  fs.writeFileSync(path.join(dir, 'c.json'), '{"c": 1}\n');
  const Module = require('node:module');
  const originals = [Module._resolveFilename, Module._extensions['.js'], Module.prototype._compile];
  const timer = installBootLoadTimer({ env: {}, rootDir: dir });
  let loaded;
  let report;
  try {
    loaded = require(path.join(dir, 'a.js'));
  } finally {
    report = timer.finish();
  }
  assert.deepEqual(loaded, { b: 'b', c: { c: 1 }, again: 'b' });
  assert.deepEqual([Module._resolveFilename, Module._extensions['.js'], Module.prototype._compile], originals);
  assert.equal(report.phases.top_level.modules, 3);
  assert.deepEqual(report.slowest.map((entry) => entry.file).sort(), ['a.js', 'b.js', 'c.json']);
});
