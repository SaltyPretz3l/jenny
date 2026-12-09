'use strict';

// Times main-process module loading during boot, split by phase, so a slow
// launch says where its time went: finding a file (resolve), opening and
// reading it (read), or compiling and running it (run). A first launch of the
// day spends seconds here that a warm launch does not (see the startup cold
// launch plan).
//
// It wraps three CommonJS loader hooks and only measures: every call goes to
// the original with the same arguments. finish() puts the originals back, so
// nothing is wrapped after boot. JENNY_ENABLE_BOOT_LOAD_TIMER=0 turns it off.

const path = require('node:path');

const SLOWEST_LIMIT = 5;
const TIMED_EXTENSIONS = Object.freeze(['.js', '.json', '.node']);

function createInactiveTimer() {
  return { active: false, mark: () => Date.now(), finish: () => null };
}

function describeFile(rootDir, filename) {
  const relative = rootDir ? path.relative(rootDir, String(filename)) : '';
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return path.basename(String(filename));
  return relative.split(path.sep).join('/');
}

function installBootLoadTimer({
  enabled = true,
  env = process.env,
  Module = require('node:module'),
  now = () => performance.now(),
  rootDir = '',
  firstPhase = 'top_level',
} = {}) {
  if (!enabled || String(env?.JENNY_ENABLE_BOOT_LOAD_TIMER || '').trim() === '0') return createInactiveTimer();
  const extensions = Module?._extensions;
  const originalResolve = Module?._resolveFilename;
  const originalCompile = Module?.prototype?._compile;
  if (!extensions || typeof originalResolve !== 'function' || typeof originalCompile !== 'function') {
    return createInactiveTimer();
  }

  const phases = [];
  const slowest = [];
  const stack = [];
  let phase = null;
  let active = true;
  let report = null;

  function startPhase(name) {
    const startedAt = now();
    if (phase) phase.wallMs = startedAt - phase.startedAt;
    phase = { name: String(name), startedAt, wallMs: 0, modules: 0, resolveMs: 0, readMs: 0, runMs: 0 };
    phases.push(phase);
  }

  function record(filename, readMs, runMs) {
    phase.modules += 1;
    phase.readMs += readMs;
    phase.runMs += runMs;
    const cost = readMs + runMs;
    if (slowest.length === SLOWEST_LIMIT && cost <= slowest[slowest.length - 1].cost) return;
    slowest.push({ cost, filename, readMs, runMs });
    slowest.sort((a, b) => b.cost - a.cost);
    if (slowest.length > SLOWEST_LIMIT) slowest.pop();
  }

  function timedResolve(...args) {
    if (!active) return originalResolve.apply(this, args);
    const startedAt = now();
    try {
      return originalResolve.apply(this, args);
    } finally {
      const elapsed = now() - startedAt;
      phase.resolveMs += elapsed;
      const frame = stack[stack.length - 1];
      if (frame) frame.excludedMs += elapsed;
    }
  }

  // The loader reads the file, then calls _compile: the gap is the read.
  function timedCompile(...args) {
    const frame = stack[stack.length - 1];
    if (active && frame && frame.compileAt === 0) frame.compileAt = now();
    return originalCompile.apply(this, args);
  }

  function timedExtension(extension, original) {
    return function timedLoad(module, filename) {
      if (!active) return original.call(this, module, filename);
      const frame = { startedAt: now(), compileAt: 0, excludedMs: 0 };
      stack.push(frame);
      try {
        return original.call(this, module, filename);
      } finally {
        stack.pop();
        const total = now() - frame.startedAt;
        const parent = stack[stack.length - 1];
        if (parent) parent.excludedMs += total;
        // JSON has no compile step: its whole load is the read and the parse.
        let readMs = extension === '.json' ? total - frame.excludedMs : 0;
        if (frame.compileAt !== 0) readMs = frame.compileAt - frame.startedAt;
        record(filename, readMs, Math.max(total - frame.excludedMs - readMs, 0));
      }
    };
  }

  const wrapped = [];
  for (const extension of TIMED_EXTENSIONS) {
    const original = extensions[extension];
    if (typeof original !== 'function') continue;
    const timed = timedExtension(extension, original);
    extensions[extension] = timed;
    wrapped.push({ extension, original, timed });
  }
  Module._resolveFilename = timedResolve;
  Module.prototype._compile = timedCompile;
  startPhase(firstPhase);

  function mark(nextPhase) {
    if (active) startPhase(nextPhase);
    return Date.now();
  }

  function finish() {
    if (report) return report;
    const finishedAt = now();
    phase.wallMs = finishedAt - phase.startedAt;
    active = false;
    // Put back only what is still ours: a later wrapper keeps its own chain.
    for (const { extension, original, timed } of wrapped) {
      if (extensions[extension] === timed) extensions[extension] = original;
    }
    if (Module._resolveFilename === timedResolve) Module._resolveFilename = originalResolve;
    if (Module.prototype._compile === timedCompile) Module.prototype._compile = originalCompile;
    report = {
      phases: Object.fromEntries(phases.map((entry) => [entry.name, {
        wallMs: Math.round(entry.wallMs),
        modules: entry.modules,
        resolveMs: Math.round(entry.resolveMs),
        readMs: Math.round(entry.readMs),
        runMs: Math.round(entry.runMs),
      }])),
      slowest: slowest.map((entry) => ({
        file: describeFile(rootDir, entry.filename),
        readMs: Math.round(entry.readMs),
        runMs: Math.round(entry.runMs),
      })),
    };
    return report;
  }

  return { active: true, mark, finish };
}

module.exports = { installBootLoadTimer };
