/* renderer/features/renderer-ide-preview-point-tray.js — Row 284 ("Point at
 * something in a preview and ask for a change", plain HTML/CSS trial).
 *
 * Owns Point-mode state and the calm bottom tray (D1 A linked confirmation
 * strip with clickable HTML + matched CSS links and inline prompt, plus D3 A
 * honest stop banner for script-created/unlinked elements). Uses pure DOM +
 * inventoryActionButton / inventoryTextField (no raw HTML primitives). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdePreviewPointTray = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};
  function noop() {}

  function resolveActionButton() {
    const fn = (globalRef.inventory && globalRef.inventory.actionButton) || globalRef.inventoryActionButton;
    if (fn && typeof fn.createElement === 'function') return fn;
    if (typeof require === 'function') {
      try { return require('../inventory/action-button'); } catch (_error) { /* unavailable */ }
    }
    return null;
  }

  function resolveTextField() {
    const fn = (globalRef.inventory && globalRef.inventory.textField) || globalRef.inventoryTextField;
    if (typeof fn === 'function') return fn;
    if (typeof require === 'function') {
      try { return require('../inventory/text-field'); } catch (_error) { /* unavailable */ }
    }
    return null;
  }

  function parseSingleNode(doc, win, markup) {
    const Parser = win?.DOMParser || globalRef.DOMParser;
    if (typeof Parser !== 'function' || !markup) return null;
    const parsed = new Parser().parseFromString(markup, 'text/html');
    const first = parsed.body?.firstElementChild;
    return first ? doc.importNode(first, true) : null;
  }

  function lineLabel(file, startLine, endLine) {
    const start = Number(startLine) || 0;
    const end = Number(endLine) || start;
    if (!start) return file;
    return end > start ? `${file}:${start}–${end}` : `${file}:${start}`;
  }

  function makeBtn(doc, actionButton, opts, onClick) {
    const el = actionButton && typeof actionButton.createElement === 'function'
      ? actionButton.createElement(doc, opts)
      : null;
    if (!el) return null;
    if (typeof onClick === 'function') el.addEventListener('click', onClick);
    return el;
  }

  function createPreviewPointController(deps) {
    const d = deps || {};
    const getHostEl = typeof d.getHostEl === 'function' ? d.getHostEl : () => null;
    const getBarEl = typeof d.getBarEl === 'function' ? d.getBarEl : () => null;
    const windowRef = d.windowRef || globalRef.window || globalRef;
    const isEnabled = typeof d.isEnabled === 'function' ? d.isEnabled : () => true;
    const isOutside = typeof d.isOutside === 'function' ? d.isOutside : () => false;
    const isVisible = typeof d.isVisible === 'function' ? d.isVisible : () => {
      const hostEl = getHostEl();
      return Boolean(hostEl && !hostEl.classList?.contains('hidden'));
    };
    const onModeChange = typeof d.onModeChange === 'function' ? d.onModeChange : noop;
    const onOpenFileAtLine = typeof d.onOpenFileAtLine === 'function' ? d.onOpenFileAtLine : noop;
    const onAskJenny = typeof d.onAskJenny === 'function' ? d.onAskJenny : noop;

    let pointing = false;
    let picked = null;
    let trayEl = null;
    let currentPath = '';
    let currentKind = '';
    let currentReady = false;
    let disposed = false;

    function focusPointButton() {
      const btn = getBarEl()?.querySelector?.('[data-preview-point]');
      if (btn && !btn.disabled) btn.focus?.({ preventScroll: true });
    }

    function computeBarState() {
      if (!isEnabled() || currentKind !== 'html' || !currentPath) {
        return { state: 'hidden', title: '' };
      }
      if (isOutside(currentPath)) {
        return {
          state: 'disabled',
          title: jt('ide.previewStage.pointOutsideDisabled', 'Point works on HTML files inside this project'),
        };
      }
      if (!currentReady) {
        return {
          state: 'disabled',
          title: jt('ide.previewStage.pointNotReadyDisabled', 'Reload a working HTML preview to point'),
        };
      }
      return {
        state: pointing ? 'active' : 'idle',
        title: pointing
          ? jt('ide.previewStage.pointStopTitle', 'Stop pointing (Esc)')
          : jt('ide.previewStage.pointStartTitle', 'Pick an element to change'),
      };
    }

    function removeTray() {
      if (trayEl) {
        trayEl.remove();
        trayEl = null;
      }
    }

    function clearPick({ focusPoint = false } = {}) {
      picked = null;
      removeTray();
      if (focusPoint) focusPointButton();
    }

    function setPointing(next, { notify = true, keepTray = false } = {}) {
      const target = Boolean(next) && computeBarState().state !== 'hidden' && computeBarState().state !== 'disabled';
      if (target) clearPick();
      if (target === pointing) return pointing;
      pointing = target;
      if (notify) onModeChange(pointing, { keepTray });
      return pointing;
    }

    function toggle() {
      const info = computeBarState();
      if (!pointing && (info.state === 'hidden' || info.state === 'disabled')) return false;
      return setPointing(!pointing);
    }

    function submitLinked(entry, inputEl) {
      if (!entry || !entry.linked || !entry.html) return;
      const instruction = String(inputEl?.value || '').trim();
      onAskJenny({
        kind: 'preview_element_change',
        preferDockedChat: true,
        path: entry.html.file,
        startLine: entry.html.startLine,
        endLine: entry.html.endLine,
        tag: entry.html.tag,
        element: entry.element || entry.html.tag,
        text: entry.text || '',
        snippet: entry.html.snippet || '',
        cssRules: Array.isArray(entry.cssRules) ? entry.cssRules : [],
        instruction,
      });
      clearPick();
    }

    function renderTray() {
      removeTray();
      if (disposed || !picked) return;
      const hostEl = getHostEl();
      const doc = hostEl?.ownerDocument;
      const actionButton = resolveActionButton();
      if (!hostEl || !doc || !actionButton) return;

      const tray = doc.createElement('div');
      tray.className = 'ide-preview-pick-tray';
      tray.setAttribute('data-preview-pick-tray', picked.linked ? 'linked' : 'unlinked');
      tray.setAttribute('role', 'region');
      tray.setAttribute('aria-label', jt('ide.previewStage.pickTrayLabel', 'Picked preview element'));

      if (picked.linked && picked.html) {
        const head = doc.createElement('div');
        head.className = 'ide-preview-pick-head';
        const dot = doc.createElement('span');
        dot.className = 'status-dot status-dot--ok';
        dot.setAttribute('aria-hidden', 'true');
        const elName = doc.createElement('span');
        elName.className = 'ide-preview-pick-el';
        elName.textContent = picked.element || `<${picked.html.tag}>`;
        head.append(dot, elName);
        if (picked.text) {
          const textSpan = doc.createElement('span');
          textSpan.className = 'ide-preview-pick-label';
          textSpan.textContent = `“${picked.text}”`;
          textSpan.title = picked.text;
          head.appendChild(textSpan);
        }
        const actions = doc.createElement('div');
        actions.className = 'ide-preview-pick-actions';
        const againBtn = makeBtn(doc, actionButton, {
          variant: 'ghost', size: 'sm',
          label: jt('ide.previewStage.pickAnother', 'Pick another'),
          dataset: { 'preview-pick-again': 'true' },
        }, () => setPointing(true));
        const cancelBtn = makeBtn(doc, actionButton, {
          variant: 'ghost', size: 'sm',
          label: jt('common.cancel', 'Cancel'),
          dataset: { 'preview-pick-cancel': 'true' },
        }, () => clearPick({ focusPoint: true }));
        if (againBtn) actions.appendChild(againBtn);
        if (cancelBtn) actions.appendChild(cancelBtn);
        head.appendChild(actions);

        const links = doc.createElement('div');
        links.className = 'ide-preview-pick-links';
        const htmlLoc = lineLabel(picked.html.file, picked.html.startLine, picked.html.endLine);
        const htmlBtn = makeBtn(doc, actionButton, {
          plain: true,
          className: 'ide-preview-src-link',
          label: jt('ide.previewStage.pickHtmlLink', 'HTML · {loc}', { loc: htmlLoc }),
          title: jt('ide.previewStage.openInEditor', 'Open in editor'),
          dataset: { 'preview-pick-open': 'html' },
        }, () => onOpenFileAtLine(picked.html.file, picked.html.startLine));
        if (htmlBtn) links.appendChild(htmlBtn);

        const cssRules = Array.isArray(picked.cssRules) ? picked.cssRules : [];
        for (const rule of cssRules) {
          const cssLoc = `${rule.file}:${rule.startLine}`;
          const cssBtn = makeBtn(doc, actionButton, {
            plain: true,
            className: 'ide-preview-src-link ide-preview-src-link--css',
            label: jt('ide.previewStage.pickCssLink', 'CSS · {selector} ({loc})', { selector: rule.selector, loc: cssLoc }),
            title: jt('ide.previewStage.openCssRule', 'Open CSS rule in editor'),
            dataset: { 'preview-pick-open': 'css' },
          }, () => onOpenFileAtLine(rule.file, rule.startLine));
          if (cssBtn) links.appendChild(cssBtn);
        }

        const form = doc.createElement('div');
        form.className = 'ide-preview-pick-form';
        const textField = resolveTextField();
        const promptLabel = jt('ide.previewStage.pickPromptPlaceholder', 'What should Jenny change?');
        const fieldWrap = textField
          ? parseSingleNode(doc, windowRef, textField({
            className: 'ide-preview-pick-input-wrap',
            placeholder: promptLabel,
            ariaLabel: promptLabel,
            dataset: { 'preview-pick-input': 'true' },
          }))
          : null;
        const input = fieldWrap?.querySelector?.('[data-preview-pick-input]') || null;
        if (input) {
          input.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' && !event.isComposing) {
              event.preventDefault();
              submitLinked(picked, input);
            }
          });
        }
        const askBtn = makeBtn(doc, actionButton, {
          variant: 'primary', size: 'sm',
          label: jt('ide.previewStage.askJenny', 'Ask Jenny'),
          dataset: { 'preview-pick-ask': 'true' },
        }, () => submitLinked(picked, input));
        if (fieldWrap) form.appendChild(fieldWrap);
        if (askBtn) form.appendChild(askBtn);

        tray.append(head, links, form);
        hostEl.appendChild(tray);
        trayEl = tray;
        input?.focus?.({ preventScroll: true });
        return;
      }

      // D3 A: strict honest stop when no static HTML source line matches.
      const stopRow = doc.createElement('div');
      stopRow.className = 'ide-preview-pick-stop';
      const warnDot = doc.createElement('span');
      warnDot.className = 'status-dot status-dot--warn';
      warnDot.setAttribute('aria-hidden', 'true');
      const copy = doc.createElement('span');
      const strong = doc.createElement('strong');
      strong.textContent = jt('ide.previewStage.pickUnlinkedTitle', 'Can’t link this element to HTML source reliably.');
      const detail = picked.container
        ? jt('ide.previewStage.pickUnlinkedContainer', ' It was created by a script inside <{tag}>.', { tag: picked.container.tag })
        : jt('ide.previewStage.pickUnlinkedDetail', ' It isn’t written directly in this HTML file.');
      copy.append(strong, doc.createTextNode(detail));
      stopRow.append(warnDot, copy);

      const foot = doc.createElement('div');
      foot.className = 'ide-preview-pick-links';
      if (picked.container) {
        const containerLoc = lineLabel(picked.container.file, picked.container.startLine, picked.container.startLine);
        const containerBtn = makeBtn(doc, actionButton, {
          plain: true,
          className: 'ide-preview-src-link',
          label: jt('ide.previewStage.openContainer', 'Open container · {loc}', { loc: containerLoc }),
          title: jt('ide.previewStage.openInEditor', 'Open in editor'),
          dataset: { 'preview-pick-open': 'container' },
        }, () => onOpenFileAtLine(picked.container.file, picked.container.startLine));
        if (containerBtn) foot.appendChild(containerBtn);
      }
      const actions = doc.createElement('div');
      actions.className = 'ide-preview-pick-actions';
      const againBtn = makeBtn(doc, actionButton, {
        variant: 'primary', size: 'sm',
        label: jt('ide.previewStage.pickAnother', 'Pick another'),
        dataset: { 'preview-pick-again': 'true' },
      }, () => setPointing(true));
      const cancelBtn = makeBtn(doc, actionButton, {
        variant: 'ghost', size: 'sm',
        label: jt('common.cancel', 'Cancel'),
        dataset: { 'preview-pick-cancel': 'true' },
      }, () => clearPick({ focusPoint: true }));
      if (againBtn) actions.appendChild(againBtn);
      if (cancelBtn) actions.appendChild(cancelBtn);
      foot.appendChild(actions);

      tray.append(stopRow, foot);
      hostEl.appendChild(tray);
      trayEl = tray;
      (againBtn || cancelBtn)?.focus?.({ preventScroll: true });
    }

    function handlePick(resolved) {
      if (disposed || !pointing) return;
      pointing = false;
      if (!resolved) {
        onModeChange(false, { keepTray: false });
        focusPointButton();
        return;
      }
      picked = resolved;
      renderTray();
      onModeChange(false, { keepTray: true });
    }

    function handleHidden() {
      if (!pointing) return false;
      pointing = false;
      return true;
    }

    function syncTarget(path, kind, ready) {
      const targetChanged = path !== currentPath || kind !== currentKind;
      currentPath = String(path || '');
      currentKind = String(kind || '');
      currentReady = Boolean(ready);
      const info = computeBarState();
      if (targetChanged || info.state === 'hidden' || info.state === 'disabled') {
        if (pointing) pointing = false;
        clearPick();
      }
      return computeBarState();
    }

    function onWindowKeydown(event) {
      if (disposed || event.key !== 'Escape' || event.isComposing) return;
      if (!isVisible()) return;
      const hostEl = getHostEl();
      const target = event.target;
      // Never steal Escape from an open menu, dialog, or popover outside the preview host.
      if (target && typeof target.closest === 'function'
        && (!hostEl || !hostEl.contains(target))
        && target.closest('[role="dialog"], [role="menu"], [role="listbox"], .inv-popover')) {
        return;
      }
      if (pointing) {
        event.preventDefault();
        event.stopPropagation();
        setPointing(false);
        focusPointButton();
      } else if (picked && (!hostEl || !target || hostEl.contains(target) || target === hostEl.ownerDocument?.body)) {
        event.preventDefault();
        event.stopPropagation();
        clearPick({ focusPoint: true });
      }
    }

    windowRef?.addEventListener?.('keydown', onWindowKeydown, true);

    function dispose() {
      if (disposed) return;
      disposed = true;
      pointing = false;
      clearPick();
      windowRef?.removeEventListener?.('keydown', onWindowKeydown, true);
    }

    return {
      barState: computeBarState,
      clearPick,
      dispose,
      handleHidden,
      handlePick,
      isPointing: () => pointing,
      setPointing,
      syncTarget,
      toggle,
    };
  }

  return { createPreviewPointController, lineLabel };
});
