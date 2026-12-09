/* renderer/chat/renderer-chat-dialogs.js - the Memory and Instructions dialogs of the Chat page (row 206, C35, C36),
   opened from the Session column's Environment rows, and the counts those rows show.

   One dialog of each kind exists at a time (they are modal). A dialog opens at once, in its loading state, on what the
   sessions list knows of the chat; its folder and project name come from the chat-workspace summary, read alongside and
   handed to the dialog as `whenChat`. A row's count comes from the
   same reads the dialog makes; it is cached per chat and kind, read again when the Session column asks for a fresh one
   (it opens, or shows another chat) or when a dialog closes, and a resolved count fires `jenny:chat-dialog-counts` on the window so the Session column repaints. Nothing here writes;
   the dialogs own Forget, Undo and the agentj.md save. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererChatDialogs = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d) { return d; };

  const KINDS = Object.freeze(['memory', 'instructions']);
  const HOST_IDS = Object.freeze({ memory: 'memoryDialogHost', instructions: 'instructionsDialogHost' });
  const MAX_CACHED = 32;
  const GENERAL_PROJECT_ID = 'project_general';

  function createChatDialogs(deps) {
    const d = deps || {};
    const win = d.windowRef || globalThis;
    const counts = new Map(); // `${kind}\n${sessionId}` -> { value, pending }
    const dialogs = {};
    let context = { state: null, openSettings: null, getMemoryOn: null };

    const shell = () => win.jennyShell || {};
    const text = (value) => (typeof value === 'string' ? value.trim() : '');

    function chatOf(sessionId, extra) {
      const session = context.state?.sessions?.find?.((entry) => entry.id === sessionId) || null;
      const env = extra && typeof extra === 'object' ? extra : {};
      return {
        sessionId,
        projectId: text(env.project_id) || text(session?.project_id) || GENERAL_PROJECT_ID,
        projectName: text(env.project_name),
        displayPath: text(env.display_path),
      };
    }

    // The summary's Environment facts (folder, project name); {} when the bridge or the read is not there.
    async function environmentOf(sessionId) {
      try {
        const response = await shell().chatWorkspace?.getSummary?.({ schema_version: 1, session_id: sessionId });
        const summary = response?.ok === true ? response.summary : null;
        return summary?.session_id === sessionId ? (summary.environment?.data || {}) : {};
      } catch (_error) {
        return {};
      }
    }

    function openSettings(sectionId, options) {
      const open = context.openSettings;
      if (typeof open === 'function') open(sectionId, options);
    }

    function openFileInWorkspace(relPath, projectId) {
      const CustomEventCtor = win.CustomEvent;
      if (typeof CustomEventCtor !== 'function' || typeof win.dispatchEvent !== 'function') return false;
      const detail = { path: relPath, line: 1, column: 1, preferIde: true };
      if (projectId && projectId !== GENERAL_PROJECT_ID) detail.projectId = projectId;
      const event = new CustomEventCtor('ide:open-file-at-line', { cancelable: true, detail });
      win.dispatchEvent(event);
      return event.defaultPrevented === true;
    }

    // Each kind gets its own host id: it is also the overlay manager's stack id.
    function dialogFactory(kind) {
      const primitive = win.inventoryMasterDetailDialog;
      return typeof primitive?.createMasterDetailDialog === 'function'
        ? (options) => primitive.createMasterDetailDialog({ document: win.document, hostId: HOST_IDS[kind], ...options }) : null;
    }

    let current = null; // the chat the open dialog shows
    let latestOpen = null; // the newest open: an older one's late facts are dropped

    function build(kind) {
      if (dialogs[kind]) return dialogs[kind];
      const factory = dialogFactory(kind);
      if (!factory) return null;
      const getChat = () => current || chatOf('', null);
      if (kind === 'memory') {
        const module = win.rendererMemoryDialog;
        if (typeof module?.createMemoryDialog !== 'function') return null;
        dialogs.memory = module.createMemoryDialog({
          document: win.document,
          dialogFactory: factory,
          memoryApi: shell().memory || null,
          getFeatures: () => context.state?.features || {},
          getChat,
          isAvailable: () => context.state?.backend?.mode !== 'external' && typeof shell().memory?.listApproved === 'function',
          // The chat's own memory switches, from the Session column's source; null while they are not known.
          isMemoryOn: () => (typeof context.getMemoryOn === 'function' ? context.getMemoryOn(getChat().sessionId) : null),
          openSettings,
          openMemoryInSettings: (memory) => d.openMemoryInSettings?.(memory, { openSettings }),
        });
      } else {
        const module = win.rendererInstructionsDialog;
        const sources = win.rendererInstructionsSources;
        if (typeof module?.createInstructionsDialog !== 'function' || !sources) return null;
        dialogs.instructions = module.createInstructionsDialog({
          document: win.document,
          dialogFactory: factory,
          sources,
          sourceDeps: {
            chatWorkspaceApi: shell().chatWorkspace || null,
            personalityApi: shell().personality || null,
            skillsApi: shell().skills || null,
            contextPreview: win.rendererContextPreview || null,
          },
          getChat,
          openSettings,
          openFileInWorkspace: (relPath) => openFileInWorkspace(relPath, getChat().projectId),
          formatTokens: (value) => win.rendererContextPreview?.formatTokens?.(value) ?? String(value),
        });
      }
      return dialogs[kind];
    }

    function key(kind, sessionId) { return `${kind}\n${sessionId}`; }

    function announce(sessionId) {
      const CustomEventCtor = win.CustomEvent;
      if (typeof CustomEventCtor === 'function' && typeof win.dispatchEvent === 'function') {
        win.dispatchEvent(new CustomEventCtor('jenny:chat-dialog-counts', { detail: { sessionId } }));
      }
    }

    function refreshCount(kind, sessionId) {
      const entryKey = key(kind, sessionId);
      const entry = counts.get(entryKey) || { value: null, pending: false };
      if (entry.pending) return;
      const dialog = build(kind);
      if (!dialog || typeof dialog.count !== 'function') return;
      entry.pending = true;
      counts.delete(entryKey);
      counts.set(entryKey, entry); // newest last: the oldest chat leaves first
      while (counts.size > MAX_CACHED) counts.delete(counts.keys().next().value);
      void Promise.resolve()
        .then(() => dialog.count(chatOf(sessionId, null)))
        .catch(() => null)
        .then((value) => {
          entry.pending = false;
          const next = Number.isInteger(value) && value >= 0 ? value : null;
          if (next === entry.value) return;
          entry.value = next;
          announce(sessionId);
        });
    }

    /* The number a Session row shows, or null while it is not known. `options.fresh` starts a new read (the Session
       column opened or switched chat); the old number stands until it answers. */
    function count(kind, sessionId, options) {
      const sid = text(sessionId);
      if (!sid || !KINDS.includes(kind)) return null;
      const entry = counts.get(key(kind, sid));
      if (!entry || options?.fresh === true) refreshCount(kind, sid);
      return entry ? entry.value : null;
    }

    /* Opens a dialog on a chat. `options`: { sessionId, opener, fallbackFocusTo }. Returns false when it cannot open
       (its modules are not loaded): the caller keeps today's path to Settings.
       Row 211 Wave B: the two dialogs read as one window. Each carries the header switcher; choosing the other one
       opens it on the same chat with no entrance animation, focus on the switcher, and the first opener kept, so
       closing either returns focus to the Session row. Instructions asks about an unsaved draft before it lets go. */
    function open(kind, options) {
      const o = options || {};
      const sid = text(o.sessionId);
      if (!sid || !KINDS.includes(kind)) return false;
      const dialog = build(kind);
      if (!dialog) return false;
      KINDS.forEach((other) => { if (other !== kind) dialogs[other]?.close?.(); });
      const request = { kind, sid };
      latestOpen = request;
      current = chatOf(sid, null);
      // The folder and project name arrive alongside (one local read): the dialog is not held back for them.
      // A switch hands the read it already has to the other dialog instead of asking again.
      const whenEnv = o.whenEnv || environmentOf(sid);
      const whenChat = whenEnv.then((env) => {
        if (latestOpen === request) current = chatOf(sid, env);
      });
      const opener = o.opener || null;
      const fallbackFocusTo = o.fallbackFocusTo || null;
      const switcher = {
        label: jt('chat.dialogs.switcherLabel', 'Show'),
        options: [
          { value: 'instructions', label: jt('chat.dialogs.instructions', 'Instructions') },
          { value: 'memory', label: jt('chat.dialogs.memory', 'Memory') },
        ],
        onSwitch: (next) => { if (latestOpen === request && KINDS.includes(next) && next !== kind) open(next, { sessionId: sid, opener, fallbackFocusTo, whenEnv, switched: true }); },
      };
      dialog.open({ opener, fallbackFocusTo, whenChat, switcher, ...(o.switched === true ? { instant: true, initialFocus: 'switcher' } : {}), onClose: () => refreshCount(kind, sid) });
      return true;
    }

    // The app's facts the dialogs read: the shell state and the Settings opener.
    function configure(next) {
      const n = next || {};
      context = {
        state: n.state || context.state,
        openSettings: typeof n.openSettings === 'function' ? n.openSettings : context.openSettings,
        getMemoryOn: typeof n.getMemoryOn === 'function' ? n.getMemoryOn : context.getMemoryOn,
      };
    }

    function dispose() {
      KINDS.forEach((kind) => { dialogs[kind]?.destroy?.(); delete dialogs[kind]; });
      counts.clear();
      current = null;
      latestOpen = null;
    }

    return { configure, open, count, dispose, chatOf: (sessionId) => chatOf(sessionId, null) };
  }

  // The app's one instance; tests make their own with createChatDialogs.
  const shared = createChatDialogs({
    openMemoryInSettings: (memory, { openSettings }) => {
      const open = globalThis.rendererMemoryInSettings;
      if (typeof open === 'function') return open(memory);
      return openSettings('memories', { refresh: true });
    },
  });

  return { createChatDialogs, configure: shared.configure, open: shared.open, count: shared.count, dispose: shared.dispose, KINDS };
});
