'use strict';
// Row 244 slice S1 (PROJECT_HOOKS_2026-12-14.md, sections 3.1 and 3.4): loads a
// project's `.jenny/hooks.json` and says which hooks may run. `root` is always the
// main project folder. What the owner confirmed lives in Jenny's trust store, never
// in the project. A confirmed guard that no longer matches its confirmation is
// reported as `lapsed`, judged by the matcher and event the owner confirmed, so
// editing the file cannot quietly switch it off. This module runs nothing.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { rootKey } = require('./workspace-project-environment');
const { normalizeRelativePath } = require('./workspace-project-trust');
const {
  HOOK_EVENTS, LIMITS, TOOL_EVENTS, definitionHash, matcherCovers, parseHooksFile,
} = require('./workspace-project-hooks-schema');

const HOOKS_DIR = '.jenny';
const HOOKS_FILE = 'hooks.json';

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const isMissing = (error) => error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
const noFile = () => ({ state: 'none', code: null, hookId: null, hooks: [] });
const invalidFile = (code, hookId = null) => ({ state: 'invalid', code, hookId, hooks: [] });

// The stored confirmation, or null when there is none worth holding anything to.
function confirmedOf(entry) {
  const confirmed = entry?.confirmed;
  if (!confirmed || typeof confirmed !== 'object') return null;
  if (!HOOK_EVENTS.includes(confirmed.event) || typeof confirmed.matcher !== 'string') return null;
  return confirmed.files && typeof confirmed.files === 'object' ? confirmed : null;
}

// Characters that hide or reorder text on screen: bidirectional controls, zero-width and other format
// characters. They are written out so a script cannot read differently from what it runs.
const HIDDEN_RE = /[\p{Cf}\u2028\u2029]|[^\P{Cc}\t\n\r]/gu;

function showHidden(text) {
  return text.replace(HIDDEN_RE, (char) => `[U+${char.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}]`);
}

// What the owner reads, or null when the bytes are not UTF-8 text.
function reviewText(bytes) {
  if (bytes.includes(0)) return null;
  try {
    return showHidden(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (_error) {
    return null;
  }
}

const entryOf = (stored, id) => (Object.hasOwn(stored, id) ? stored[id] : null);

function covers(definition, event, toolName) {
  if (definition.event !== event) return false;
  return !TOOL_EVENTS.includes(event) || matcherCovers(definition.matcher, toolName);
}

function sameFiles(confirmed, files) {
  return Object.keys(confirmed.files).length === files.length
    && files.every((file) => Object.hasOwn(confirmed.files, file.path) && confirmed.files[file.path] === file.sha256);
}

function statusOf(problem, confirmed, hash, files) {
  if (problem) return 'unreadable';
  if (!confirmed) return 'new';
  return confirmed.definition_sha256 === hash && sameFiles(confirmed, files) ? 'trusted' : 'changed';
}

function tokenOf(hash, files) {
  const pairs = files.map((file) => [file.path, file.sha256]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  return sha256(JSON.stringify([hash, pairs]));
}

// A hook the owner confirmed that the file no longer defines (or cannot be read to).
function absentHook(id, entry, status) {
  const confirmed = confirmedOf(entry);
  return {
    id,
    event: confirmed.event,
    matcher: confirmed.matcher,
    command: [],
    files: Object.entries(confirmed.files).map(([file, hash]) => ({ path: file, sha256: hash, lines: null, code: null })),
    timeout_seconds: null,
    status,
    off: entry.off === true,
    token: null,
    code: null,
  };
}

/**
 * @param {object} deps
 * @param {() => (object|null)} deps.getTrust the project trust store, or null
 * @param {(level: string, event: string, fields: object) => void} [deps.logger]
 */
function createProjectHooks({ getTrust, logger = () => {} } = {}) {
  const { platform } = process;
  const impl = platform === 'win32' ? path.win32 : path.posix;

  function log(level, event, fields) {
    try {
      logger(level, event, fields);
    } catch (_error) {
      // logging never breaks a trust decision
    }
  }

  function trustStore() {
    try {
      return getTrust?.() || null;
    } catch (_error) {
      return null;
    }
  }

  const storedFor = (trust, root) => (trust ? trust.readHooks(root) : {});

  async function realpathOrNull(target) {
    try {
      return await fs.promises.realpath(target);
    } catch (_error) {
      return null;
    }
  }

  function inside(rootReal, target) {
    const relative = impl.relative(rootReal, target);
    return relative !== '' && relative !== '..' && !relative.startsWith(`..${impl.sep}`) && !impl.isAbsolute(relative);
  }

  // Whether `.jenny/hooks.json` is a real folder holding a real file inside the root.
  async function safeHooksPath(rootReal) {
    const folder = path.join(rootReal, HOOKS_DIR);
    const file = path.join(folder, HOOKS_FILE);
    try {
      if (!(await fs.promises.lstat(folder)).isDirectory()) return false;
      if (!(await fs.promises.lstat(file)).isFile()) return false;
    } catch (_error) {
      return false;
    }
    const real = await realpathOrNull(file);
    return real !== null && inside(rootReal, real);
  }

  async function isLink(target) {
    try {
      return (await fs.promises.lstat(target)).isSymbolicLink();
    } catch (_error) {
      return false;
    }
  }

  // Nothing opened: no file, unless a link that leads nowhere is standing in for it.
  async function missingFile(rootReal) {
    const folder = path.join(rootReal, HOOKS_DIR);
    const linked = await isLink(folder) || await isLink(path.join(folder, HOOKS_FILE));
    return linked ? invalidFile('unsafe_path') : noFile();
  }

  // At most one byte over the cap is read, however large the file is or becomes.
  async function readCapped(handle) {
    const buffer = Buffer.alloc(LIMITS.fileBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    return buffer.subarray(0, length);
  }

  function parseBytes(bytes) {
    if (bytes.length > LIMITS.fileBytes) return invalidFile('too_large');
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch (_error) {
      return invalidFile('bad_encoding');
    }
    const parsed = parseHooksFile(text);
    return parsed.ok ? { state: 'ok', code: null, hookId: null, hooks: parsed.hooks } : invalidFile(parsed.code, parsed.hookId);
  }

  async function readDefinitions(rootReal) {
    let handle = null;
    try {
      // O_NONBLOCK so that a FIFO planted there cannot hang the open.
      handle = await fs.promises.open(path.join(rootReal, HOOKS_DIR, HOOKS_FILE),
        fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
    } catch (error) {
      if (isMissing(error)) return missingFile(rootReal);
    }
    try {
      if (!(await safeHooksPath(rootReal))) return invalidFile('unsafe_path');
      return handle ? parseBytes(await readCapped(handle)) : invalidFile('unreadable');
    } catch (_error) {
      return invalidFile('unreadable');
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  async function load(root) {
    const rootReal = typeof root === 'string' && root !== '' ? await realpathOrNull(root) : null;
    return { rootReal, ...(rootReal ? await readDefinitions(rootReal) : noFile()) };
  }

  // The real path of an argument that names an existing regular file, and whether
  // that file is in the project (as written, or once links are followed).
  async function projectFile(rootReal, argument) {
    const target = path.resolve(rootReal, argument);
    const real = await realpathOrNull(target);
    if (real === null) return null;
    try {
      if (!(await fs.promises.stat(real)).isFile()) return null;
    } catch (_error) {
      return null;
    }
    return { real, inProject: inside(rootReal, target) || inside(rootReal, real) };
  }

  // One argument as it will be passed: a listed file becomes its real path in the
  // main folder; any other project file is refused, because nothing hashes it.
  async function resolveArgument(rootReal, argument, listed) {
    const named = listed.byName.get(normalizeRelativePath(argument));
    if (named) return { value: named, listed: true };
    const found = await projectFile(rootReal, argument);
    if (found && listed.byKey.has(rootKey(found.real, platform))) return { value: found.real, listed: true };
    return { value: argument, listed: false, code: found?.inProject ? 'unlisted_file' : null };
  }

  function badProgram(rootReal, program) {
    if (!/[\\/]/.test(program)) return false;
    return !impl.isAbsolute(program) || inside(rootReal, path.resolve(program));
  }

  async function resolveCommand(rootReal, hook) {
    const byName = new Map();
    for (const name of hook.files) {
      const real = await realpathOrNull(path.resolve(rootReal, name));
      if (real) byName.set(name, real);
    }
    const listed = { byName, byKey: new Set([...byName.values()].map((real) => rootKey(real, platform))) };
    const argv = [];
    let code = null;
    for (const [index, argument] of hook.command.entries()) {
      const resolved = await resolveArgument(rootReal, argument, listed);
      argv.push(resolved.value);
      code = code || resolved.code || null;
      if (index === 0 && !resolved.listed && !code && badProgram(rootReal, argument)) code = 'bad_program';
    }
    return { argv, code, files: [...byName.values()] };
  }

  async function hashFiles(trust, root, names) {
    const files = [];
    for (const name of names) {
      const hashed = trust ? await trust.hashFile(root, name) : { ok: false, code: 'no_store' };
      files.push(hashed.ok
        ? { path: name, sha256: hashed.sha256, lines: hashed.lines, code: null }
        : { path: name, sha256: null, lines: null, code: hashed.code });
    }
    return files;
  }

  // One defined hook as it stands now, against what was confirmed for its id.
  async function inspect({ trust, root, rootReal, stored }, hook) {
    const entry = entryOf(stored, hook.id);
    const files = await hashFiles(trust, root, hook.files);
    const command = await resolveCommand(rootReal, hook);
    const problem = Boolean(command.code) || (trust !== null && files.some((file) => file.code));
    const hash = definitionHash(hook);
    const status = statusOf(problem, confirmedOf(entry), hash, files);
    const confirmable = !problem && files.every((file) => !file.code);
    return {
      shown: {
        ...hook,
        files,
        status,
        off: entry?.off === true,
        token: confirmable ? tokenOf(hash, files) : null,
        code: command.code,
      },
      run: { id: hook.id, argv: command.argv, files: command.files, timeoutMs: hook.timeout_seconds * 1000 },
    };
  }

  async function contextFor(root) {
    const trust = trustStore();
    const loaded = await load(root);
    return { trust, root, ...loaded, stored: storedFor(trust, root) };
  }

  async function describe(root) {
    const context = await contextFor(root);
    const hooks = [];
    for (const hook of context.hooks) hooks.push((await inspect(context, hook)).shown);
    const defined = new Set(context.hooks.map((hook) => hook.id));
    const status = context.state === 'invalid' ? 'unreadable' : 'removed';
    for (const [id, entry] of Object.entries(context.stored)) {
      if (!defined.has(id) && confirmedOf(entry)) hooks.push(absentHook(id, entry, status));
    }
    return { state: context.state, code: context.code, hookId: context.hookId, hooks };
  }

  /** One hook with the text of its files, from the same bytes its token stands for. */
  async function review(root, id) {
    const trust = trustStore();
    if (!trust) return { ok: false, code: 'unavailable' };
    const shown = (await describe(root)).hooks.find((hook) => hook.id === id);
    if (!shown) return { ok: false, code: 'not_found' };
    if (!shown.token) return { ok: false, code: 'unreadable' };
    const files = [];
    for (const file of shown.files) {
      const read = await trust.hashFile(root, file.path, { withBytes: true });
      if (!read.ok || read.sha256 !== file.sha256) return { ok: false, code: 'changed' };
      files.push({ path: file.path, lines: file.lines, text: reviewText(read.bytes) });
    }
    return { ok: true, hook: shown, files, token: shown.token };
  }

  async function confirm(root, id, token) {
    const trust = trustStore();
    if (!trust) return { ok: false, code: 'unavailable' };
    const shown = (await describe(root)).hooks.find((hook) => hook.id === id);
    if (typeof token !== 'string' || !shown?.token || shown.token !== token) return { ok: false, code: 'changed' };
    const saved = trust.updateHooks(root, (map) => {
      map[id] = {
        off: entryOf(map, id)?.off === true,
        confirmed: {
          event: shown.event,
          matcher: shown.matcher,
          definition_sha256: definitionHash({ ...shown, files: shown.files.map((file) => file.path) }),
          files: Object.fromEntries(shown.files.map((file) => [file.path, file.sha256])),
          at: Date.now(),
        },
      };
    });
    if (saved.ok) log('INFO', 'workspace_project_hooks.confirmed', { hook_id: id, event: shown.event });
    return saved;
  }

  async function confirmRemoval(root, id) {
    const trust = trustStore();
    if (!trust) return { ok: false, code: 'unavailable' };
    const loaded = await load(root);
    // An unreadable file does not say the hook is gone.
    if (loaded.state === 'invalid') return { ok: false, code: 'invalid_file' };
    if (loaded.hooks.some((hook) => hook.id === id)) return { ok: false, code: 'present' };
    if (!entryOf(trust.readHooks(root), id)) return { ok: false, code: 'not_found' };
    const saved = trust.updateHooks(root, (map) => { delete map[id]; });
    if (saved.ok) log('INFO', 'workspace_project_hooks.removal_confirmed', { hook_id: id });
    return saved;
  }

  async function setOff(root, id, off) {
    const trust = trustStore();
    if (!trust) return { ok: false, code: 'unavailable' };
    const loaded = await load(root);
    const known = loaded.hooks.some((hook) => hook.id === id) || Boolean(entryOf(trust.readHooks(root), id));
    if (!known) return { ok: false, code: 'not_found' };
    const saved = trust.updateHooks(root, (map) => {
      const confirmed = entryOf(map, id)?.confirmed || null;
      if (off !== true && !confirmed) delete map[id];
      else map[id] = { off: off === true, confirmed };
    });
    if (saved.ok) log('INFO', 'workspace_project_hooks.switched', { hook_id: id, off: off === true });
    return saved;
  }

  // Confirmed, switched-on entries: the only hooks that can run or lapse.
  function armed(stored) {
    return Object.entries(stored).filter(([, entry]) => entry?.off !== true && confirmedOf(entry));
  }

  async function plan(root, event, toolName = '') {
    const answer = { run: [], lapsed: [] };
    const trust = trustStore();
    const entries = new Map(armed(storedFor(trust, root)));
    if (entries.size === 0) return answer;
    const context = await contextFor(root);
    const lapse = (id, reason) => {
      const entry = entries.get(id);
      if (entry && covers(entry.confirmed, event, toolName)) answer.lapsed.push({ id, event, reason });
    };
    for (const hook of context.hooks) {
      const entry = entries.get(hook.id);
      // Hash only what could matter to this call.
      if (!entry || !(covers(hook, event, toolName) || covers(entry.confirmed, event, toolName))) continue;
      const { shown, run } = await inspect(context, hook);
      if (shown.status !== 'trusted') lapse(hook.id, shown.status);
      else if (covers(hook, event, toolName)) answer.run.push(run);
    }
    const defined = new Set(context.hooks.map((hook) => hook.id));
    for (const id of entries.keys()) {
      if (!defined.has(id)) lapse(id, context.state === 'invalid' ? 'unreadable' : 'removed');
    }
    return answer;
  }

  // Every armed entry either runs on its confirmed event (still trusted) or lapses
  // on it, so the store alone answers this: no disk read of the hooks file.
  async function events(root) {
    const found = new Set(armed(storedFor(trustStore(), root)).map(([, entry]) => entry.confirmed.event));
    return Object.fromEntries(HOOK_EVENTS.map((event) => [event, found.has(event)]));
  }

  // ---- a specialist's own hooks (row 257 Wave 6) ----
  // Its definitions come from its approved file, not from hooks.json, and its approval holds the hash of every script
  // they list (`files`). `root` is where those scripts are; for a personal specialist that is outside the project,
  // whose own files it may then not name: nobody approved them.

  async function ownContext({ root, projectRoot, hooks, files = {} }) {
    const [trust, rootReal, projectReal] = [trustStore(), await realpathOrNull(root), await realpathOrNull(projectRoot || root)];
    const stored = Object.fromEntries(hooks.map((hook) => [hook.id, { off: false, confirmed: { event: hook.event, matcher: hook.matcher,
      definition_sha256: definitionHash(hook), files: Object.fromEntries(hook.files.map((name) => [name, Object.hasOwn(files, name) ? files[name] : ''])) } }]));
    return trust && rootReal ? { trust, root, rootReal, projectReal, stored } : null;
  }

  async function inspectOwn(context, hook) {
    const answer = await inspect(context, hook);
    if (answer.shown.code || !context.projectReal) return answer;
    for (const argument of answer.run.argv) {
      if (!answer.run.files.includes(argument) && (await projectFile(context.projectReal, argument))?.inProject) {
        return { ...answer, shown: { ...answer.shown, status: 'unreadable', code: 'unlisted_file' } };
      }
    }
    return answer;
  }

  /** What each hook runs, for the owner to read before approving: its command and the text of its scripts. */
  async function reviewOwn(own) {
    const context = await ownContext(own);
    const shown = [];
    for (const hook of own.hooks) {
      const seen = context ? (await inspectOwn(context, hook)).shown : { files: hook.files.map((name) => ({ path: name })), code: null };
      const files = [];
      for (const file of seen.files) {
        const read = context ? await context.trust.hashFile(own.root, file.path, { withBytes: true }) : { ok: false };
        const text = read.ok ? reviewText(read.bytes) : null;
        // A program that is not text can't be read before it is approved, so it can't be approved either.
        const code = read.ok ? (text === null ? 'not_text' : null) : file.code || 'unreadable';
        files.push({ path: file.path, sha256: read.sha256 || null, lines: read.lines ?? null, code, text });
      }
      shown.push({ id: hook.id, event: hook.event, matcher: hook.matcher, command: hook.command, timeout_seconds: hook.timeout_seconds, code: seen.code, files });
    }
    return shown;
  }

  /** `plan` for a specialist's hooks. Each says the folder its files are in: a personal specialist's is not the project's. */
  async function planOwn(own, event, toolName = '') {
    const answer = { run: [], lapsed: [] };
    const due = own.hooks.filter((hook) => covers(hook, event, toolName));
    const context = due.length ? await ownContext(own) : null;
    for (const hook of due) {
      const { shown, run } = context ? await inspectOwn(context, hook) : { shown: { status: 'unreadable' } };
      if (shown.status === 'trusted') answer.run.push({ ...run, root: own.root });
      else answer.lapsed.push({ id: hook.id, event, reason: shown.status });
    }
    return answer;
  }

  return Object.freeze({ describe, review, confirm, confirmRemoval, setOff, plan, events, planOwn, reviewOwn });
}

module.exports = { HOOKS_DIR, HOOKS_FILE, createProjectHooks, showHidden };
