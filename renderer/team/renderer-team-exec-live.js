/* Team tab: the live output of a command in a Project Chat (row 145, C6 and C7). One per conversation. It keeps what the
 * `team_exec_output` events of a running `run_command` brought, per call: bounded, in arrival order, as plain text, and
 * serves it two ways: the newest line (the one quiet line under the live line, `lastLine`) and the Work panel's live output
 * pane (`decorate`: the desktop's `.tool-live-output`, following new output unless the reader scrolled up).
 *
 * The output is a machine's: it is text from the first byte (escape sequences and control characters out, set with
 * `textContent`, never markup). It is a view, never the record: when the tool result is saved the call is `settle`d, its
 * live state goes, and the row is drawn from the saved result (nothing the live view missed is lost).
 *
 * `createExecLive({ limitBytes = 262144, maxCalls = 4 })` -> { take(event), lastLine(id), text(id), cut(id), has(id), settle(id),
 * noteMode(id, mode), mode(id), size(), decorate(rootNode, messages), dispose() }. `take` answers whether anything changed. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTeamExecLive = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  function lazy(global, file) { if (globalThis[global]) return globalThis[global]; try { return typeof require === 'function' ? require(file) : null; } catch (_error) { return null; } }
  const actionButton = (o) => {
    const fn = (globalThis.inventory && globalThis.inventory.actionButton) || lazy('inventoryActionButton', '../inventory/action-button');
    return typeof fn === 'function' ? fn(o) : '';
  };
  const menuApi = () => (globalThis.inventory && globalThis.inventory.contextMenu) || globalThis.inventoryContextMenu || lazy('inventoryContextMenu', '../inventory/context-menu');

  const LIMITS = Object.freeze({ id: 200, chunk: 65536, line: 400, tail: 4096, modes: 16, skipped: 32 });
  const COPY_RESET_MS = 1500;
  const MODES = new Set(['copy', 'synced']);
  const STICKY_SLACK = 24; // px from the bottom that still counts as following (the desktop pane's own slack)
  // Escape sequences (CSI, OSC, the two-character ones), then every control character but newline and tab.
  // eslint-disable-next-line no-control-regex -- control characters are exactly what this removes.
  const ESCAPES = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -/]*[@-~]|\u001b[@-Z\\-_]/g;
  // eslint-disable-next-line no-control-regex
  const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

  const str = (v) => (typeof v === 'string' ? v : '');
  const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  const plain = (text) => text.replace(ESCAPES, '').replace(CONTROLS, '');
  const lastLineOf = (text) => {
    const lines = text.slice(-LIMITS.tail).split('\n');
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim();
      if (line) return line.length > LIMITS.line ? line.slice(0, LIMITS.line) : line;
    }
    return '';
  };

  function createExecLive({ limitBytes = 262144, maxCalls = 4 } = {}) {
    const calls = new Map(); // call id -> { text, bytes, seq, last, cut, settled }
    const modes = new Map();
    const panes = new Map(); // call id -> { el, pre, note, shown, stick, top }
    const opened = new Set(); // the calls whose row the panel opened once (after that the reader's own toggle rules)
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let gone = false;

    function trim(entry) {
      const bytes = encoder.encode(entry.text);
      const kept = decoder.decode(bytes.subarray(bytes.length - limitBytes)).replace(/^\uFFFD+/u, ''); // never half a character
      entry.text = kept;
      entry.bytes = encoder.encode(kept).length;
      entry.cut = true;
    }
    function room() {
      while (calls.size > maxCalls) {
        const settled = [...calls].find(([, entry]) => entry.settled);
        calls.delete((settled || calls.entries().next().value)[0]);
      }
    }

    function take(event) {
      const e = obj(event);
      const id = str(e.call_id);
      if (gone || !id || id.length > LIMITS.id || !Number.isSafeInteger(e.seq) || e.seq < 0 || typeof e.text !== 'string') return false;
      let entry = calls.get(id);
      if (entry && (entry.settled || e.seq <= entry.seq)) return false;
      if (!entry) { entry = { text: '', bytes: 0, seq: -1, last: '', cut: false, settled: false }; calls.set(id, entry); room(); }
      entry.seq = e.seq;
      const text = plain(e.text.slice(0, LIMITS.chunk));
      if (!text) return false;
      entry.text += text;
      entry.bytes += encoder.encode(text).length;
      if (entry.bytes > limitBytes) trim(entry);
      entry.last = lastLineOf(entry.text) || entry.last;
      return true;
    }
    const live = (id) => { const entry = calls.get(id); return entry && !entry.settled ? entry : null; };

    /** The result is saved: the live state of this call goes, and what comes late for it is ignored. */
    function settle(id) {
      const entry = calls.get(id);
      if (!entry) return;
      Object.assign(entry, { text: '', bytes: 0, last: '', cut: false, settled: true });
      removePane(id);
    }

    function noteMode(id, mode) {
      if (gone || !id || !MODES.has(mode)) return;
      modes.delete(id);
      modes.set(id, mode);
      while (modes.size > LIMITS.modes) modes.delete(modes.keys().next().value);
    }

    // ---------------------------------------------------------- the Work panel

    async function writeClipboard(doc, text) {
      if (!text) return false;
      const win = (doc && doc.defaultView) || globalThis;
      const clip = (win.jennyShell && win.jennyShell.clipboard) || (win.navigator && win.navigator.clipboard);
      if (!clip || typeof clip.writeText !== 'function') return false;
      try { await clip.writeText(String(text)); return true; } catch (_error) { return false; }
    }
    function selectionIn(doc, container) {
      const win = (doc && doc.defaultView) || globalThis;
      const sel = (doc && typeof doc.getSelection === 'function' && doc.getSelection()) || (win && typeof win.getSelection === 'function' && win.getSelection());
      if (!sel || sel.isCollapsed || !sel.rangeCount) return '';
      const range = sel.getRangeAt(0);
      return container.contains(range.commonAncestorContainer) ? String(sel.toString ? sel.toString() : sel).trim() : '';
    }
    function commandOf(messages, id, row) {
      for (const m of Array.isArray(messages) ? messages : []) {
        const tc = obj(obj(m).tool_call);
        if (str(tc.call_id) !== id) continue;
        const direct = str(obj(tc.input).command).trim();
        if (direct) return direct;
        const raw = str(tc.input_json).trim();
        if (raw) { try { const parsed = JSON.parse(raw); if (str(parsed && parsed.command).trim()) return str(parsed.command).trim(); } catch (_error) { /* ignore */ } }
      }
      const domCmd = row && (row.querySelector('.bash-command code, pre.bash-command') || row.querySelector('.tool-call-row-summary'));
      return domCmd ? str(domCmd.textContent).trim() : '';
    }
    async function copyWithFeedback(pane, doc) {
      if (!pane.shown || !(await writeClipboard(doc, pane.shown))) return false;
      const btn = pane.copyBtn;
      if (!btn || gone) return true;
      const win = (doc && doc.defaultView) || globalThis;
      btn.textContent = jt('common.copied', 'Copied');
      btn.setAttribute('data-copy-status', 'copied');
      if (pane.copyTimer) win.clearTimeout(pane.copyTimer);
      pane.copyTimer = win.setTimeout(() => {
        pane.copyTimer = null;
        if (gone || !pane.copyBtn) return;
        pane.copyBtn.textContent = jt('team.conv.copyOutput', 'Copy output');
        pane.copyBtn.removeAttribute('data-copy-status');
      }, COPY_RESET_MS);
      return true;
    }

    function removePane(id) {
      const pane = panes.get(id);
      if (!pane) return;
      if (pane.copyTimer) {
        const win = (pane.el.ownerDocument && pane.el.ownerDocument.defaultView) || globalThis;
        win.clearTimeout(pane.copyTimer);
        pane.copyTimer = null;
      }
      pane.el.removeEventListener('scroll', pane.onScroll);
      pane.el.removeEventListener('click', pane.onClick);
      pane.el.removeEventListener('contextmenu', pane.onContextMenu);
      pane.el.remove();
      panes.delete(id);
    }
    function createPane(doc, id) {
      const el = doc.createElement('div');
      el.className = 'tool-live-output team-live-output';
      el.setAttribute('data-tool-live-output', id);
      const bar = doc.createElement('div');
      bar.className = 'tool-live-output-bar team-live-output__bar';
      const title = doc.createElement('span');
      title.className = 'tool-call-section-kicker';
      title.textContent = jt('team.conv.liveOutHeading', 'Live output');
      const copyLabel = jt('team.conv.copyOutput', 'Copy output');
      const tmpl = doc.createElement('template');
      tmpl.innerHTML = actionButton({ plain: true, className: 'tool-detail-copy team-live-output__copy', label: copyLabel, ariaLabel: copyLabel, title: copyLabel, dataset: { 'live-output-action': 'copy' } });
      const copyBtn = tmpl.content.firstElementChild;
      bar.append(title);
      if (copyBtn) bar.append(copyBtn);
      const pre = doc.createElement('pre');
      pre.className = 'tool-live-output-text';
      const note = doc.createElement('div');
      note.className = 'tool-live-output-truncation hidden';
      el.append(bar, pre, note);
      const pane = { el, pre, note, copyBtn, copyTimer: null, command: '', shown: '', cut: false, stick: true, top: 0, onScroll: null, onClick: null, onContextMenu: null };
      pane.onScroll = () => { pane.stick = el.scrollHeight - el.scrollTop - el.clientHeight <= STICKY_SLACK; pane.top = el.scrollTop; };
      pane.onClick = (event) => {
        const btn = event.target && event.target.closest ? event.target.closest('[data-live-output-action="copy"]') : null;
        if (btn && el.contains(btn)) void copyWithFeedback(pane, doc);
      };
      pane.onContextMenu = (event) => {
        const api = menuApi();
        if (!api || typeof api.show !== 'function') return;
        const selected = selectionIn(doc, el);
        const items = [];
        if (selected) items.push({ value: 'copy-selection', label: jt('team.conv.copySelection', 'Copy selection'), action: () => void writeClipboard(doc, selected) });
        items.push({ value: 'copy-output', label: jt('team.conv.copyOutput', 'Copy output'), disabled: !pane.shown, action: () => void copyWithFeedback(pane, doc) });
        if (pane.command) items.push({ value: 'copy-command', label: jt('team.conv.copyCommand', 'Copy command'), action: () => void writeClipboard(doc, pane.command) });
        event.preventDefault();
        event.stopPropagation();
        api.show({ anchorX: event.clientX, anchorY: event.clientY, rootEl: el, restoreFocusTo: pane.copyBtn || el, ariaLabel: jt('team.conv.liveOutMenu', 'Live output actions'), items });
      };
      el.addEventListener('scroll', pane.onScroll);
      el.addEventListener('click', pane.onClick);
      el.addEventListener('contextmenu', pane.onContextMenu);
      panes.set(id, pane);
      return pane;
    }
    // Follows the end unless the reader scrolled up; a pane put back in a redrawn row is put back where it was.
    function place(pane, body, text, cut, command) {
      const moved = pane.el.parentNode !== body;
      if (moved) body.append(pane.el);
      if (command) pane.command = command;
      if (pane.shown !== text) { pane.pre.textContent = text; pane.shown = text; }
      if (pane.cut !== cut) {
        pane.note.textContent = cut ? jt('team.conv.liveOutCut', 'Output was cut at 256 KB.') : '';
        pane.note.classList.toggle('hidden', !cut);
        pane.cut = cut;
      }
      if (pane.stick) pane.el.scrollTop = pane.el.scrollHeight; else if (moved) pane.el.scrollTop = pane.top;
    }

    // The paths a synced command did not copy back, per call id, from the turn's local-shape messages.
    function skippedOf(messages) {
      const out = new Map();
      for (const m of Array.isArray(messages) ? messages : []) {
        const result = obj(obj(m).tool_result);
        const list = obj(result.metadata).skipped_protected;
        if (result.tool_name === 'run_command' && str(result.call_id) && Array.isArray(list) && list.length) out.set(result.call_id, list.slice(0, LIMITS.skipped).filter((p) => typeof p === 'string'));
      }
      return out;
    }
    // "Skipped protected path: .env", one line each under the step's header, as text. Idempotent: the same lines stay as they are.
    function listSkipped(row, paths) {
      const header = row.querySelector('.tool-call-row-header');
      if (!header) return;
      const want = paths.map((path) => jt('team.pop.skippedProtected', 'Skipped protected path: {path}', { path }));
      const have = Array.from(header.querySelectorAll(':scope > .team-pop-skipped'));
      if (have.length === want.length && have.every((el, i) => el.textContent === want[i])) return;
      have.forEach((el) => el.remove());
      for (const words of want) {
        const line = row.ownerDocument.createElement('p');
        line.className = 'tool-call-output-meta team-turn-pop__compact team-pop-skipped';
        line.setAttribute('dir', 'auto');
        line.textContent = words;
        header.append(line);
      }
    }

    /** After each draw of the panel (`rootNode`: its scroller): a command that runs has its row open with the live pane at the
     * end of its body; a skipped protected path is a line under its step; a pane whose call is settled or whose row has a
     * result goes. `messages`: the turn's local-shape messages. */
    function decorate(rootNode, messages) {
      if (gone || !rootNode || typeof rootNode.querySelectorAll !== 'function') return;
      const skipped = skippedOf(messages);
      const seen = new Set();
      for (const row of rootNode.querySelectorAll('.tool-call-row[data-tool-call-id]')) {
        const id = row.getAttribute('data-tool-call-id');
        if (skipped.has(id)) listSkipped(row, skipped.get(id));
        const entry = live(id);
        const body = row.querySelector('.tool-call-row-body');
        if (!entry || !entry.text || !body || row.hasAttribute('data-has-result')) continue;
        if (row.getAttribute('data-expanded') !== 'true' && !opened.has(id)) {
          opened.add(id);
          const toggle = row.querySelector('[data-tool-row-toggle]');
          if (toggle) { toggle.click(); return; } // the panel draws again and comes back here
        }
        opened.add(id);
        seen.add(id);
        place(panes.get(id) || createPane(row.ownerDocument, id), body, entry.text, entry.cut, commandOf(messages, id, row));
      }
      for (const id of [...panes.keys()]) if (!seen.has(id)) removePane(id);
    }

    function dispose() {
      gone = true;
      for (const id of [...panes.keys()]) removePane(id);
      calls.clear();
      modes.clear();
      opened.clear();
    }

    return { take, settle, noteMode, decorate, dispose,
      lastLine: (id) => (live(id) || { last: '' }).last, text: (id) => (live(id) || { text: '' }).text, cut: (id) => Boolean(live(id) && live(id).cut),
      has: (id) => live(id) !== null, mode: (id) => modes.get(id) || '', size: () => [...calls.values()].filter((entry) => !entry.settled).length };
  }

  return { createExecLive };
});
