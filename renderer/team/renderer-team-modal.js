/* renderer/team/renderer-team-modal.js
 *
 * Shared centered modal host over inventory/step-modal.js for Jenny Team overlays.
 * Supports imperative open/close and declarative sync(spec), step transitions without
 * nested modals, both-down-and-up backdrop dismissal, canClose() guards, and in-place
 * update() that preserves focus, text selection, open <details>, and [data-team-secret]
 * DOM values (never persisted in JS state).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root);
    return;
  }
  root.rendererTeamModal = factory(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  const NO_FOCUS = Object.freeze({});
  const FOCUSABLE = 'input, textarea, select, button, summary, a[href], [tabindex]';
  const NON_TEXT_INPUTS = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image', 'range', 'color']);
  const FIRST_FIELD = 'input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled])';

  function sanitizeId(value, fallback) {
    const normalized = String(value || '').trim();
    return /^[A-Za-z0-9_-]+$/.test(normalized) ? normalized : (fallback || 'step-modal');
  }

  function resolveStepModal(explicit) {
    if (explicit) return explicit;
    if (root && root.inventory && root.inventory.stepModal) return root.inventory.stepModal;
    if (root && root.inventoryStepModal) return root.inventoryStepModal;
    if (typeof module === 'object' && module.exports) {
      try { return require('../inventory/step-modal'); } catch (_error) { /* unavailable */ }
    }
    return null;
  }

  function resolveDoc(opt) {
    if (typeof opt === 'function') return opt();
    if (opt) return opt;
    return (root && root.document) || (typeof document !== 'undefined' ? document : null);
  }

  function applyFocus(el, selectText) {
    if (!el || typeof el.focus !== 'function' || el.isConnected === false) return;
    try { el.focus({ preventScroll: true }); }
    catch (_error) { try { el.focus(); } catch (_fallback) { /* ignore */ } }
    if (selectText && typeof el.select === 'function') {
      try { el.select(); } catch (_error) { /* ignore */ }
    }
  }

  function secretKey(el, index) {
    return el.id || (el.dataset && el.dataset.teamSecret) || el.name || ('idx:' + index);
  }

  function detailsKey(el, index) {
    return el.id || (el.dataset && (el.dataset.disclosure || el.dataset.teamFold || el.dataset.teamDetails)) || ('idx:' + index);
  }

  function captureFocus(mountRoot, doc) {
    const active = doc && doc.activeElement;
    if (!active || !mountRoot || !mountRoot.contains(active) || active.nodeType !== 1) return null;
    const ds = active.dataset || {};
    let key = null;
    if (active.id) key = { kind: 'id', id: active.id };
    else if (ds.stepModalAction) key = { kind: 'modalAction', v: ds.stepModalAction };
    else if (ds.teamSecret) key = { kind: 'secret', v: ds.teamSecret };
    else if (ds.teamAction) {
      key = { kind: 'teamAction', tag: active.tagName, v: ds.teamAction,
        member: ds.memberId || '', team: ds.teamId || '', k: ds.key || '', value: ds.value || '' };
    } else if (active.name) {
      key = { kind: 'name', tag: active.tagName, name: active.name, type: active.type || '', value: active.value || '' };
    } else if (active.classList && active.classList.contains('inv-segmented-option') && ds.value !== undefined) {
      const seg = active.closest && active.closest('[data-inv-segmented]');
      if (seg) key = { kind: 'seg', id: seg.getAttribute('data-inv-segmented') || '', v: ds.value };
    } else if (active.tagName === 'SUMMARY' && active.parentElement && active.parentElement.tagName === 'DETAILS') {
      const all = Array.from(mountRoot.querySelectorAll('details'));
      const idx = all.indexOf(active.parentElement);
      if (idx >= 0) key = { kind: 'summary', v: detailsKey(active.parentElement, idx) };
    }
    const snap = { key, start: null, end: null, dir: undefined };
    try {
      if (typeof active.selectionStart === 'number') {
        snap.start = active.selectionStart;
        snap.end = active.selectionEnd;
        snap.dir = active.selectionDirection;
      }
    } catch (_error) { /* input type does not expose selection */ }
    return snap;
  }

  function findFocused(mountRoot, key) {
    if (!mountRoot || !key) return null;
    const list = mountRoot.querySelectorAll(FOCUSABLE);
    for (const el of list) {
      if (el.disabled) continue;
      const ds = el.dataset || {};
      if (key.kind === 'id' && el.id === key.id) return el;
      if (key.kind === 'modalAction' && ds.stepModalAction === key.v) return el;
      if (key.kind === 'secret' && ds.teamSecret === key.v) return el;
      if (key.kind === 'teamAction' && el.tagName === key.tag && ds.teamAction === key.v
        && (ds.memberId || '') === key.member && (ds.teamId || '') === key.team
        && (ds.key || '') === key.k && (ds.value || '') === key.value) return el;
      if (key.kind === 'name' && el.tagName === key.tag && el.name === key.name
        && (el.type || '') === key.type && (!NON_TEXT_INPUTS.has(key.type) || (el.value || '') === key.value)) return el;
      if (key.kind === 'seg' && el.classList && el.classList.contains('inv-segmented-option') && ds.value === key.v) {
        const seg = el.closest && el.closest('[data-inv-segmented]');
        if (seg && (seg.getAttribute('data-inv-segmented') || '') === key.id) return el;
      }
      if (key.kind === 'summary' && el.tagName === 'SUMMARY' && el.parentElement && el.parentElement.tagName === 'DETAILS') {
        const idx = Array.from(mountRoot.querySelectorAll('details')).indexOf(el.parentElement);
        if (idx >= 0 && detailsKey(el.parentElement, idx) === key.v) return el;
      }
    }
    return null;
  }

  function restoreCapturedFocus(mountRoot, snap) {
    if (!snap) return;
    const target = findFocused(mountRoot, snap.key);
    if (!target) {
      // Keep focus inside the modal when the active control becomes disabled or disappears.
      applyFocus(mountRoot && mountRoot.querySelector('[role="dialog"]'), false);
      return;
    }
    applyFocus(target, false);
    if (snap.start !== null && typeof target.setSelectionRange === 'function') {
      try { target.setSelectionRange(snap.start, snap.end, snap.dir); } catch (_error) { /* ignore */ }
    }
  }

  function renderHtml(stepModal, id, spec) {
    const classes = ['team-modal'];
    if (spec.wide) classes.push('inv-step-modal--wide');
    if (spec.className) classes.push(spec.className);
    return stepModal.renderStepModal({
      id,
      tone: spec.tone || 'default',
      className: classes.join(' '),
      eyebrow: spec.eyebrow || '',
      title: spec.title || '',
      status: spec.status || '',
      summary: spec.summary || '',
      progress: spec.progress,
      bodyHtml: spec.bodyHtml || '',
      actions: spec.actions || [],
      footerLeadHtml: spec.footerLeadHtml || '',
    });
  }

  function resolveInitialSelector(spec, mountRoot) {
    const hint = spec.initialFocus;
    if (hint === 'cancel') return '[data-step-modal-action="cancel"]:not([disabled]), [data-step-modal-action]:not([disabled])';
    if (hint === 'close') return '[data-step-modal-action="close"]:not([disabled]), [data-step-modal-action]:not([disabled])';
    if (hint === 'copy') return '[data-step-modal-action="copy"]:not([disabled]), [data-team-action*="copy"]:not([disabled]), [data-step-modal-action]:not([disabled])';
    if (hint === 'primary') return '.inv-step-modal-action--primary:not([disabled]), [data-step-modal-action]:not([disabled])';
    if (hint === 'field') return FIRST_FIELD;
    if (typeof hint === 'string' && hint) return hint;
    if (spec.tone === 'danger') return '[data-step-modal-action="cancel"]:not([disabled]), [data-step-modal-action]:not([disabled])';
    if (mountRoot && mountRoot.querySelector(FIRST_FIELD)) return FIRST_FIELD;
    if (mountRoot && mountRoot.querySelector('[data-step-modal-action="cancel"]:not([disabled])')) {
      return '[data-step-modal-action="cancel"]:not([disabled])';
    }
    return '[data-step-modal-action]:not([disabled])';
  }

  function specKey(spec, fallbackId) {
    return spec && spec.key !== undefined ? String(spec.key) : String((spec && spec.id) || fallbackId);
  }

  function createModalHost(options) {
    const opts = options && typeof options === 'object' ? options : {};
    const hostId = sanitizeId(opts.id, 'team-modal');
    let mountRoot = null;
    let lifecycle = null;
    let currentSpec = null;
    let currentId = hostId;
    let currentKey = '';
    let currentSig;
    let lastHtml = '';
    let originEl = null;
    let backdropDown = false;
    let refocusPending = false;
    let disposed = false;
    let gen = 0;

    function isOpen() {
      return Boolean(mountRoot && mountRoot.isConnected !== false && mountRoot.parentNode);
    }

    function pick(name) {
      if (currentSpec && typeof currentSpec[name] === 'function') return currentSpec[name];
      if (typeof opts[name] === 'function') return opts[name];
      return null;
    }

    function focusInitial(spec, doc, forceMicrotask) {
      if (!mountRoot) return;
      const selector = resolveInitialSelector(spec, mountRoot);
      const selectText = Boolean(spec.selectText);
      const findTarget = () => (mountRoot && (mountRoot.querySelector(selector) || mountRoot.querySelector('[role="dialog"]'))) || null;
      applyFocus(findTarget(), selectText);
      const token = gen;
      if (forceMicrotask) refocusPending = true;
      // Queued after step-modal.js's own open microtask so same-tick step transitions and selectText win.
      Promise.resolve().then(() => {
        if (gen !== token || disposed || !isOpen()) return;
        const active = doc && doc.activeElement;
        const next = findTarget();
        const forced = refocusPending;
        refocusPending = false;
        if (!next) return;
        if (forced || !active || active === doc.body || !mountRoot.contains(active) || active === next) {
          applyFocus(next, selectText);
        }
      });
      return selector;
    }

    function triggerAction(actionId, event, button) {
      const token = gen;
      const onAction = pick('onAction');
      const handled = onAction ? onAction(actionId, event, button) : undefined;
      if ((actionId === 'cancel' || actionId === 'close') && handled !== true && token === gen && isOpen()) {
        requestClose(actionId);
      }
    }

    function requestClose(reason) {
      if (!isOpen() || disposed) return false;
      const canClose = pick('canClose');
      if (canClose && canClose(reason) === false) return false;
      const token = gen;
      const onClose = pick('onClose');
      const result = onClose ? onClose(reason) : undefined;
      if (result !== false && token === gen && isOpen()) {
        close({ restore: true, reason });
      }
      return true;
    }

    function onPointerOrMouseDown(event) {
      backdropDown = event.target === mountRoot;
    }

    function onClick(event) {
      if (!mountRoot) return;
      if (event.target === mountRoot) {
        const wasDown = backdropDown;
        backdropDown = false;
        if (wasDown) requestClose('backdrop');
        return;
      }
      backdropDown = false;
      const btn = event.target && event.target.closest ? event.target.closest('[data-step-modal-action]') : null;
      if (btn && mountRoot.contains(btn)) {
        if (btn.disabled) return;
        triggerAction(btn.dataset.stepModalAction, event, btn);
        return;
      }
      const handler = pick('onClick');
      if (handler) handler(event, mountRoot);
    }

    function onInput(event) {
      const handler = pick('onInput');
      if (handler) handler(event, mountRoot);
    }

    function onChange(event) {
      const handler = pick('onChange');
      if (handler) handler(event, mountRoot);
    }

    function onKeydown(event) {
      const handler = pick('onKeydown');
      if (handler) handler(event, mountRoot);
      if (event.defaultPrevented || event.isComposing || event.key !== 'Enter') return;
      const submitAction = currentSpec && currentSpec.submitAction;
      if (!submitAction || !mountRoot) return;
      const target = event.target;
      const tag = target && target.tagName;
      const isTextareaSubmit = tag === 'TEXTAREA' && (event.ctrlKey || event.metaKey);
      const isInputSubmit = tag === 'INPUT' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
        && !NON_TEXT_INPUTS.has(String(target.type || 'text').toLowerCase());
      if (!isTextareaSubmit && !isInputSubmit) return;
      const btn = mountRoot.querySelector(`[data-step-modal-action="${submitAction}"]`);
      if (btn && btn.disabled) return;
      event.preventDefault();
      triggerAction(submitAction, event, btn);
    }

    function attach(el) {
      el.addEventListener('pointerdown', onPointerOrMouseDown);
      el.addEventListener('mousedown', onPointerOrMouseDown);
      el.addEventListener('click', onClick);
      el.addEventListener('input', onInput);
      el.addEventListener('change', onChange);
      el.addEventListener('keydown', onKeydown);
    }

    function detach(el) {
      el.removeEventListener('pointerdown', onPointerOrMouseDown);
      el.removeEventListener('mousedown', onPointerOrMouseDown);
      el.removeEventListener('click', onClick);
      el.removeEventListener('input', onInput);
      el.removeEventListener('change', onChange);
      el.removeEventListener('keydown', onKeydown);
    }

    function teardown({ restore = true, reason = 'close' } = {}) {
      if (!mountRoot && !lifecycle) return false;
      gen += 1;
      backdropDown = false;
      const el = mountRoot;
      const lc = lifecycle;
      const restoreFn = pick('restoreFocus');
      const fallbackOrigin = originEl;
      mountRoot = null;
      lifecycle = null;
      currentSpec = null;
      currentKey = '';
      currentSig = undefined;
      lastHtml = '';
      originEl = null;
      refocusPending = false;
      if (el) detach(el);
      if (lc) lc.dispose();
      if (el && el.parentNode) el.parentNode.removeChild(el);
      if (restore) {
        const returned = restoreFn ? restoreFn(reason) : undefined;
        if (returned && typeof returned.focus === 'function') applyFocus(returned, false);
        else if (!restoreFn && fallbackOrigin) applyFocus(fallbackOrigin, false);
      }
      return true;
    }

    function update(spec, updateOpts) {
      if (disposed || !spec || !isOpen()) return false;
      const doc = resolveDoc(opts.doc);
      const stepModal = resolveStepModal(opts.stepModal);
      if (!doc || !stepModal) return false;
      const refocus = Boolean(updateOpts && updateOpts.refocus);
      const nextKey = specKey(spec, currentId);
      currentSpec = spec;
      if (!refocus && nextKey === currentKey && spec.sig !== undefined && spec.sig === currentSig) return true;
      const html = renderHtml(stepModal, currentId, spec);
      if (html === lastHtml && nextKey === currentKey && !refocus) {
        currentSig = spec.sig;
        return true;
      }

      const preserve = !refocus && nextKey === currentKey;
      const focusSnap = preserve ? captureFocus(mountRoot, doc) : null;
      const bodyEl = mountRoot.querySelector('.inv-step-modal-body');
      const scrollTop = preserve && bodyEl ? bodyEl.scrollTop : 0;
      const openDetails = new Set();
      if (preserve) {
        mountRoot.querySelectorAll('details').forEach((d, i) => {
          if (d.open) openDetails.add(detailsKey(d, i));
        });
      }
      const secrets = new Map();
      if (preserve) {
        mountRoot.querySelectorAll('[data-team-secret]').forEach((el, i) => {
          if (typeof el.value === 'string') secrets.set(secretKey(el, i), el.value);
        });
      }
      try {
        const probe = doc.createElement('div');
        probe.innerHTML = html;
        const nextBackdrop = probe.firstElementChild;
        const nextSection = nextBackdrop && nextBackdrop.firstElementChild;
        if (nextSection) mountRoot.replaceChildren(nextSection);
        else mountRoot.replaceChildren();
        lastHtml = html;
        currentKey = nextKey;
        currentSig = spec.sig;
        if (preserve) {
          if (openDetails.size) {
            mountRoot.querySelectorAll('details').forEach((d, i) => {
              if (openDetails.has(detailsKey(d, i))) d.open = true;
            });
          }
          if (secrets.size) {
            mountRoot.querySelectorAll('[data-team-secret]').forEach((el, i) => {
              const k = secretKey(el, i);
              if (secrets.has(k) && typeof el.value === 'string') el.value = secrets.get(k);
            });
          }
          const nextBody = mountRoot.querySelector('.inv-step-modal-body');
          if (nextBody && scrollTop) nextBody.scrollTop = scrollTop;
          restoreCapturedFocus(mountRoot, focusSnap);
        } else {
          gen += 1;
          focusInitial(spec, doc, true);
        }
      } finally {
        secrets.clear();
      }
      return true;
    }

    function open(spec) {
      if (disposed || !spec) return false;
      const doc = resolveDoc(opts.doc);
      const stepModal = resolveStepModal(opts.stepModal);
      if (!doc || !doc.body || !stepModal || typeof stepModal.renderStepModal !== 'function') return false;
      const nextId = sanitizeId(spec.id, hostId);
      if (isOpen() && currentId === nextId) {
        const nextKey = specKey(spec, nextId);
        return update(spec, { refocus: nextKey !== currentKey });
      }
      if (mountRoot || lifecycle) teardown({ restore: false, reason: 'replace' });
      const stale = doc.querySelector(`[data-step-modal="${nextId}"]`);
      if (stale && stale.parentNode) stale.parentNode.removeChild(stale);

      gen += 1;
      backdropDown = false;
      originEl = (spec.restoreFocusTo && spec.restoreFocusTo.nodeType === 1)
        ? spec.restoreFocusTo
        : (doc.activeElement && doc.activeElement !== doc.body ? doc.activeElement : null);
      currentId = nextId;
      currentKey = specKey(spec, nextId);
      currentSig = spec.sig;
      currentSpec = spec;
      lastHtml = renderHtml(stepModal, nextId, spec);
      doc.body.insertAdjacentHTML('beforeend', lastHtml);
      mountRoot = doc.querySelector(`[data-step-modal="${nextId}"]`);
      if (!mountRoot) {
        teardown({ restore: false, reason: 'error' });
        return false;
      }
      attach(mountRoot);
      const initialFocusSelector = resolveInitialSelector(spec, mountRoot);
      if (typeof stepModal.createLifecycle === 'function') {
        lifecycle = stepModal.createLifecycle({
          documentRef: doc,
          mountRoot,
          getOverlayManager: () => opts.overlayManager || (root && root.rendererOverlayManagerController) || null,
          inertTargets: () => {
            const shell = doc.getElementById('appShell');
            return shell ? [shell] : [];
          },
          appendClientLog: typeof opts.appendClientLog === 'function' ? opts.appendClientLog : undefined,
        });
        lifecycle.open({
          id: nextId,
          onRequestClose: (reason) => requestClose(reason),
          initialFocusSelector,
          restoreFocusTo: NO_FOCUS,
        });
      }
      focusInitial(spec, doc);
      return true;
    }

    function sync(spec) {
      if (!spec) return teardown({ restore: isOpen(), reason: 'sync' });
      return open(spec);
    }

    function close(closeOpts) {
      return teardown(closeOpts);
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      teardown({ restore: false, reason: 'dispose' });
    }

    return {
      open,
      update,
      sync,
      close,
      dispose,
      isOpen,
      mount: () => (isOpen() ? mountRoot : null),
      key: () => (isOpen() ? currentKey : null),
    };
  }

  return { createModalHost };
});
