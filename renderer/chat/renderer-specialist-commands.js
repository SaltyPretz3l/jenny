/* renderer/chat/renderer-specialist-commands.js -- the specialists of the open chat as the composer commands /helper-<id> (row 257
   Wave 5, UMD). One command per specialist that applies; sending it starts a helper through `subagentControl.launchHelper` and never
   sends a chat message. Loaded lazily by renderer-skill-slash-commands.js when a chat is first open, after the New helper page's
   module, whose refusal words, shared-folder question and launch id it uses. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-subagent-launcher'));
    return;
  }
  root.rendererSpecialistCommands = factory(root.rendererSubagentLauncher);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (launcher) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  // The commands follow the open (focused) chat: its project decides which specialists apply.
  function createSpecialistSlashCommands(options) {
    const { registry, state, shell, log, now, windowRef, documentRef } = options;
    const toast = (message) => options.showToastMessage?.(message, { tone: 'warning' });
    const newId = options.newLaunchId || (() => launcher.newLaunchIdFor(windowRef));
    const owned = new Map(); // command -> what it was registered from
    const unanswered = new Map(); // a launch that threw keeps its id, so a retry cannot start a second helper
    let rows = new Map();
    let disposed = false;
    let revision = 0;
    let requestedKey = null;
    let requestedAt = -Infinity;
    let pending = null;

    function scopeOf(sessionId) {
      const id = String(sessionId || '').trim();
      const summary = id && Array.isArray(state?.sessions) ? state.sessions.find((session) => String(session?.id || '').trim() === id) : null;
      return { sessionId: id, projectId: String(summary?.project_id || '').trim() };
    }
    const keyOf = (scope) => (scope.sessionId ? JSON.stringify(scope) : '');
    const openKey = () => keyOf(scopeOf(state?.currentSessionId));
    const registered = () => new Map(registry.listCommands().map((entry) => [entry.name, entry]));

    async function readApplying(projectId) {
      let answer = null;
      try { answer = await shell.specialists.list({ projectId }); } catch (_error) { log('WARN', 'slash.specialist_command_refresh_failed', {}); }
      const found = new Map();
      if (answer?.ok !== true || answer.enabled === false) return found;
      for (const row of ['project', 'personal', 'builtin'].flatMap((group) => answer[group]?.rows || [])) {
        if (row?.applies === true && row.status === 'ready' && row.ref && row.id) found.set(`/helper-${row.id}`, row);
      }
      return found;
    }

    function apply(found) {
      rows = found;
      const before = registered();
      for (const [command, source] of owned) {
        const held = before.get(command)?.kind === 'specialist';
        if (held && JSON.stringify(found.get(command)) === source) continue;
        if (held) registry.unregister(command);
        owned.delete(command);
      }
      const taken = registered();
      for (const [command, row] of found) {
        if (taken.has(command)) continue; // already there, or a built-in command or a skill has the name
        const added = registry.register(command, String(row.description || row.name || ''), (invocation) => run(command, invocation),
          { action: 'insert', kind: 'specialist', label: String(row.name || row.id) });
        if (added === true) owned.set(command, JSON.stringify(row));
      }
    }

    function refresh() {
      const scope = scopeOf(state?.currentSessionId);
      const key = keyOf(scope);
      if (key !== requestedKey) apply(new Map()); // another chat or project: the old commands go at once
      requestedKey = key;
      requestedAt = now();
      const mine = ++revision;
      pending = key ? readApplying(scope.projectId).then((found) => {
        if (disposed || mine !== revision) return;
        if (openKey() === key) apply(found);
        else requestedKey = null; // the chat moved on while this was read
      }).finally(() => { if (mine === revision) pending = null; }) : null;
      return pending;
    }

    // Reads again on a chat or project change, or when the last read is older than maxAgeMs; null when nothing is on its way.
    function ensureScope({ maxAgeMs = Infinity } = {}) {
      if (disposed) return null;
      if (openKey() === requestedKey) {
        if (pending) return pending;
        if (now() - requestedAt <= maxAgeMs) return null;
      }
      return refresh();
    }

    // The command's handler. A refusal is `handled`, so the send path keeps the draft and adds no second message.
    async function run(command, invocation) {
      const stopped = (code) => ({ ok: false, handled: true, code });
      const refuse = (reason) => {
        toast(launcher.errorCopy(reason));
        log('WARN', 'subagent_launcher.refused', { reason });
        return stopped(reason);
      };
      const task = String(invocation.args || '').trim();
      if (!task) {
        toast(jt('settings.specialists.commandNeedsTask', 'Add a task after the command.'));
        return stopped('task_missing');
      }
      const scope = scopeOf(invocation.sessionId);
      const row = (keyOf(scope) === requestedKey && !pending ? rows : await readApplying(scope.projectId)).get(command);
      if (!row) return refuse('specialist_not_found');
      if (typeof shell.subagentControl?.launchHelper !== 'function') return refuse('disabled');
      const retryKey = JSON.stringify([scope.sessionId, row.ref, task]);
      const request = { sessionId: scope.sessionId, launchId: unanswered.get(retryKey) || newId(), task,
        mode: row.mode === 'write' ? 'write' : 'read', specialist: row.ref };
      for (;;) {
        let res;
        try { res = await shell.subagentControl.launchHelper({ ...request }); } catch (_error) {
          unanswered.set(retryKey, request.launchId);
          return refuse('unavailable');
        }
        unanswered.delete(retryKey);
        if (res?.ok === true) {
          options.announce(jt('chat.subagentLauncher.started', 'Helper started.'), `subagent-launch:${request.launchId}`);
          return { ok: true, code: 'helper_started' };
        }
        // The same folder asked about twice is a refusal; another folder is a new question.
        if (res?.reason !== 'confirm_shared' || !res.folder || res.folder === request.sharedFolder) {
          return refuse(String(res?.reason || 'unavailable').slice(0, 40));
        }
        if (!await launcher.askSharedFolder(res.folder, { windowRef, documentRef, confirm: options.confirm })) return stopped('cancelled');
        Object.assign(request, { launchId: newId(), confirmedShared: true, sharedFolder: String(res.folder) });
      }
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      apply(new Map());
    }

    return { ensureScope, dispose };
  }

  // Split view: both composers write into one registry, so they share one set of commands.
  const byRegistry = new WeakMap(); // registry -> { commands, users }
  function shareSpecialistCommands(options) {
    let shared = byRegistry.get(options.registry);
    if (!shared) byRegistry.set(options.registry, shared = { commands: createSpecialistSlashCommands(options), users: 0 });
    shared.users += 1;
    let released = false;
    return {
      ensureScope: shared.commands.ensureScope,
      dispose() {
        if (released) return;
        released = true;
        shared.users -= 1;
        if (shared.users > 0) return;
        shared.commands.dispose();
        byRegistry.delete(options.registry);
      },
    };
  }

  return { shareSpecialistCommands };
});
