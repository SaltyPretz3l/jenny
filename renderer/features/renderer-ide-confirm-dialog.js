/* renderer/features/renderer-ide-confirm-dialog.js
 *
 * Promise-returning Save / Don't Save / Cancel confirm for closing dirty tabs,
 * and the action-aware (close / reload / update-restart) window-exit prompt
 * that also lists non-file surfaces with unsaved changes.
 * Built on the inventory help-overlay primitive (focus trap, Esc, scrim, focus
 * restoration) so this file carries no raw HTML primitives - the action buttons
 * render through the inventory action-button. A single batched prompt covers a
 * multi-file Close All.
 *
 * Resolves 'save' | 'discard' | 'cancel'. Esc / scrim / the overlay close button
 * all resolve 'cancel' (the safe, non-destructive default). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeConfirmDialog = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };

  const defaultEscape = (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  function basename(path) {
    const str = String(path || '');
    const slash = str.lastIndexOf('/');
    return slash === -1 ? str : str.slice(slash + 1);
  }

  function createIdeConfirmDialog(deps) {
    const options = deps || {};
    const doc = options.document || (typeof document !== 'undefined' ? document : null);
    const escapeHtml = typeof options.escapeHtml === 'function' ? options.escapeHtml : defaultEscape;
    const actionButton = typeof options.actionButton === 'function' ? options.actionButton : null;
    const helpOverlayFactory = typeof options.helpOverlayFactory === 'function'
      ? options.helpOverlayFactory
      : null;
    // Additional consumers pass their own hostId
    // so two dialog instances never mint duplicate overlay host DOM ids.
    const hostId = String(options.hostId || 'ideConfirmCloseOverlay');

    let overlay = null;

    function ensureOverlay() {
      if (overlay || !helpOverlayFactory || !doc) {
        return overlay;
      }
      overlay = helpOverlayFactory({ document: doc, hostId });
      return overlay;
    }

    // Window-exit intents name what is about to happen; an editor-tab close
    // (no intent) keeps the original copy. Static per-intent copy keeps every
    // key a literal for the i18n ledger.
    function windowExitCopy(intent, count, name) {
      const params = { name, count };
      if (intent === 'close') {
        return {
          message: jtn('ide.confirm.exitClosePrompt', count, params, '“{name}” has unsaved changes. Save before closing Jenny?', '{count} items have unsaved changes. Save before closing Jenny?'),
          save: jt('ide.confirm.saveAndClose', 'Save and close'),
          discard: jt('ide.confirm.closeWithoutSaving', 'Close without saving'),
        };
      }
      if (intent === 'reload') {
        return {
          message: jtn('ide.confirm.exitReloadPrompt', count, params, '“{name}” has unsaved changes. Save before reloading Jenny?', '{count} items have unsaved changes. Save before reloading Jenny?'),
          save: jt('ide.confirm.saveAndReload', 'Save and reload'),
          discard: jt('ide.confirm.reloadWithoutSaving', 'Reload without saving'),
        };
      }
      if (intent === 'update-restart') {
        return {
          message: jtn('ide.confirm.exitRestartPrompt', count, params, '“{name}” has unsaved changes. Save before restarting to update?', '{count} items have unsaved changes. Save before restarting to update?'),
          save: jt('ide.confirm.saveAndRestart', 'Save and restart'),
          discard: jt('ide.confirm.restartWithoutSaving', 'Restart without saving'),
        };
      }
      return null;
    }

    // Items are dirty files (shown by basename, full path as the tooltip) and
    // non-file surfaces such as "Long-term notes" (shown by label).
    function buildBodyHtml(dirtyPaths, surfaces, intent) {
      const items = dirtyPaths.map((path) => ({ name: basename(path), title: path }))
        .concat(surfaces.map((surface) => ({ name: surface.label, title: surface.label })));
      const count = items.length;
      const name = count ? items[0].name : '';
      const exitCopy = windowExitCopy(intent, count, name);
      const messageText = exitCopy
        ? exitCopy.message
        : jtn('ide.confirm.unsavedFilesPrompt', count, { name, count }, '“{name}” has unsaved changes. Save before closing?', '{count} files have unsaved changes. Save them before closing?');
      const message = '<p class="ide-confirm-message">' + escapeHtml(messageText) + '</p>';
      const list = count > 1
        ? `<ul class="ide-confirm-list">${items
          .map((item) => `<li title="${escapeHtml(item.title)}">${escapeHtml(item.name)}</li>`)
          .join('')}</ul>`
        : '';
      const saveLabel = exitCopy
        ? exitCopy.save
        : (count > 1 ? jt('ide.confirm.saveAll', 'Save All') : jt('common.save', 'Save'));
      const discardLabel = exitCopy ? exitCopy.discard : jt('ide.confirm.dontSave', 'Don’t Save');
      const buttons = actionButton
        ? actionButton({ label: saveLabel, variant: 'primary', dataset: { 'ide-confirm-action': 'save' } })
          + actionButton({ label: discardLabel, variant: 'danger', dataset: { 'ide-confirm-action': 'discard' } })
          + actionButton({ label: jt('common.cancel', 'Cancel'), variant: 'ghost', dataset: { 'ide-confirm-action': 'cancel' } })
        : '';
      return `${message}${list}<div class="ide-confirm-actions">${buttons}</div>`;
    }

    // Open the singleton overlay with `config.bodyHtml`, resolve to whichever
    // data-ide-confirm-action button is clicked (restricted to `config.actions`),
    // or `config.onDismiss` on Esc / scrim / the close button / a missing
    // overlay. The three public dialogs below are thin wrappers over this one
    // Promise + capturing-listener lifecycle.
    function runActionDialog(config) {
      const actions = Array.isArray(config.actions) ? config.actions : [];
      const onDismiss = config.onDismiss;
      const inst = ensureOverlay();
      if (!inst || !doc) {
        return Promise.resolve(onDismiss);
      }
      return new Promise((resolve) => {
        let settled = false;
        function finish(result) {
          if (settled) {
            return;
          }
          settled = true;
          doc.removeEventListener('click', onClick, true);
          doc.removeEventListener('keydown', onKey, true);
          try { inst.close(); } catch (_error) { /* best-effort */ }
          resolve(result);
        }
        function onClick(event) {
          const target = event.target;
          const btn = target && typeof target.closest === 'function'
            ? target.closest('[data-ide-confirm-action]')
            : null;
          if (!btn) {
            return;
          }
          const action = btn.getAttribute('data-ide-confirm-action');
          if (actions.indexOf(action) !== -1) {
            event.preventDefault();
            finish(action);
          }
        }
        // `accept` only: a key answers, arrows walk the answers.
        function onKey(event) {
          // Ctrl+2 is a view shortcut elsewhere and a held key is not a decision.
          if (!config.keys || event.ctrlKey || event.altKey || event.metaKey || event.isComposing) return;
          if (Object.hasOwn(config.keys, event.key)) {
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat) finish(config.keys[event.key]);
          } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            const rows = [...doc.querySelectorAll('[data-ide-confirm-action]')];
            if (!rows.length) return;
            event.preventDefault();
            const step = event.key === 'ArrowDown' ? 1 : rows.length - 1;
            rows[(rows.indexOf(doc.activeElement) + step) % rows.length].focus();
          }
        }
        doc.addEventListener('click', onClick, true);
        doc.addEventListener('keydown', onKey, true);
        inst.open({
          title: config.title,
          titleId: config.titleId,
          bodyHtml: config.bodyHtml,
          closeLabel: config.closeLabel,
          onClose: () => finish(onDismiss),
        });
        if (config.focusAction) {
          // The overlay may take focus next tick; the safe answer must end up holding it.
          const focusSafeAnswer = () => doc.querySelector(`[data-ide-confirm-action="${config.focusAction}"]`)?.focus();
          focusSafeAnswer();
          setTimeout(focusSafeAnswer, 0);
        }
      });
    }

    // Save / Don't Save / Cancel for closing dirty tabs. If the overlay
    // primitive is unavailable (a restricted shell), resolves 'cancel' rather
    // than silently discarding.
    function confirmClose(payload) {
      const dirtyPaths = (payload && Array.isArray(payload.dirtyPaths) ? payload.dirtyPaths : [])
        .map((path) => String(path || ''))
        .filter(Boolean);
      const surfaces = (payload && Array.isArray(payload.surfaces) ? payload.surfaces : [])
        .filter((surface) => surface && surface.label)
        .map((surface) => ({ label: String(surface.label) }));
      const intent = payload && typeof payload.intent === 'string' ? payload.intent : '';
      return runActionDialog({
        title: jt('ide.confirm.unsavedChanges', 'Unsaved changes'),
        titleId: 'ideConfirmCloseTitle',
        bodyHtml: buildBodyHtml(dirtyPaths, surfaces, intent),
        closeLabel: jt('ide.confirm.cancelKeepEditing', 'Cancel and keep editing'),
        actions: ['save', 'discard', 'cancel'],
        onDismiss: 'cancel',
      });
    }

    // Generic yes/no confirm. Resolves true only on the confirm button; Esc /
    // scrim / cancel / a missing overlay all resolve false (the safe,
    // non-destructive default). Used by the git slice for "Discard Changes".
    function confirm(payload) {
      const config = payload || {};
      const variant = config.variant === 'danger' ? 'danger' : 'primary';
      const cancelLabel = String(config.cancelLabel || jt('common.cancel', 'Cancel'));
      if (!actionButton) {
        return Promise.resolve(false);
      }
      const buttons = actionButton({ label: String(config.confirmLabel || 'Confirm'), variant, dataset: { 'ide-confirm-action': 'confirm' } })
        + actionButton({ label: cancelLabel, variant: 'ghost', dataset: { 'ide-confirm-action': 'cancel' } });
      return runActionDialog({
        title: String(config.title || jt('ide.confirm.areYouSure', 'Are you sure?')),
        titleId: 'ideConfirmGenericTitle',
        bodyHtml: `<p class="ide-confirm-message">${escapeHtml(String(config.message || ''))}</p>`
          + `<div class="ide-confirm-actions">${buttons}</div>`,
        closeLabel: cancelLabel,
        actions: ['confirm', 'cancel'],
        onDismiss: 'cancel',
      }).then((result) => result === 'confirm');
    }

    // Accept step for a choice that removes a safeguard: the two answers are the
    // buttons, "no" holds focus, keys 1 and 2 answer. Resolves true only on "yes";
    // Any other outcome resolves false.
    function accept(payload) {
      const config = payload || {};
      if (!actionButton) {
        return Promise.resolve(false);
      }
      const answer = (action, label, detail, key, danger) => actionButton({
        plain: true,
        className: 'inv-context-menu-item' + (danger ? ' inv-context-menu-item--danger' : ''),
        title: String(label),
        dataset: { 'ide-confirm-action': action },
        trustedHtml: `<span class="inv-context-menu-text"><span>${escapeHtml(String(label))}</span>`
          + `<span class="inv-context-menu-description">${escapeHtml(String(detail))}</span></span>`
          + `<span class="inv-context-menu-shortcut" aria-hidden="true">${key}</span>`,
      });
      const points = (Array.isArray(config.points) ? config.points : [])
        .map((point) => `<li>${escapeHtml(String(point))}</li>`).join('');
      return runActionDialog({
        title: String(config.title || ''),
        titleId: 'ideConfirmAcceptTitle',
        bodyHtml: `<p class="ide-confirm-message">${escapeHtml(String(config.message || ''))}</p>`
          + `<ul class="ide-confirm-list ide-confirm-points">${points}</ul>`
          + `<p class="ide-confirm-footnote">${escapeHtml(String(config.footnote || ''))}</p>`
          + `<div class="ide-confirm-answers">${answer('no', config.noLabel, config.noDetail, '1', false)}`
          + `${answer('yes', config.yesLabel, config.yesDetail, '2', true)}</div>`,
        closeLabel: String(config.noLabel || ''),
        actions: ['no', 'yes'],
        keys: { 1: 'no', 2: 'yes' },
        focusAction: 'no',
        onDismiss: 'no',
      }).then((result) => result === 'yes');
    }

    // Three-choice guard for switching branches with a dirty working tree.
    // Resolves 'shelve' | 'switch' | 'cancel' (the last on dismiss). Copy is a
    // static template with a computed, pluralized count - no narration. The
    // caller owns the headline (single source of the count copy); falls back to
    // the same template when it is not supplied.
    function confirmBranchSwitch(payload) {
      const config = payload || {};
      const count = Math.max(0, Number(config.count) || 0);
      if (!actionButton) {
        return Promise.resolve('cancel');
      }
      const headline = typeof config.message === 'string' && config.message
        ? config.message
        : jtn('ide.branches.uncommittedChanges', count, { count }, 'You have {count} uncommitted change.', 'You have {count} uncommitted changes.');
      const buttons = actionButton({ label: jt('ide.confirm.shelveAndSwitch', 'Shelve & switch'), variant: 'primary', dataset: { 'ide-confirm-action': 'shelve' } })
        + actionButton({ label: jt('ide.confirm.switchAnyway', 'Switch anyway'), variant: 'danger', dataset: { 'ide-confirm-action': 'switch' } })
        + actionButton({ label: jt('common.cancel', 'Cancel'), variant: 'ghost', dataset: { 'ide-confirm-action': 'cancel' } });
      return runActionDialog({
        title: jt('ide.confirm.switchBranchTitle', 'Switch branch?'),
        titleId: 'ideConfirmBranchSwitchTitle',
        bodyHtml: `<p class="ide-confirm-message">${escapeHtml(headline)}</p>`
          + '<p class="ide-confirm-message">' + escapeHtml(jt('ide.confirm.branchSwitchDetail', 'Shelving sets them aside so you can restore them later. Switching anyway carries them to the new branch.')) + '</p>'
          + `<div class="ide-confirm-actions">${buttons}</div>`,
        closeLabel: jt('common.cancel', 'Cancel'),
        actions: ['shelve', 'switch', 'cancel'],
        onDismiss: 'cancel',
      });
    }

    // A choice among labelled actions plus Cancel. Resolves the chosen action,
    // or 'cancel' on Esc / scrim / close / a missing overlay (the safe default).
    function choose(payload) {
      const config = payload || {};
      const choices = (Array.isArray(config.choices) ? config.choices : [])
        .filter((choice) => choice && /^[a-z][a-z-]{0,31}$/.test(String(choice.action || '')) && choice.action !== 'cancel');
      const cancelLabel = String(config.cancelLabel || jt('common.cancel', 'Cancel'));
      if (!actionButton || !choices.length) {
        return Promise.resolve('cancel');
      }
      const buttons = choices.map((choice) => actionButton({
        label: String(choice.label || choice.action),
        variant: choice.variant,
        dataset: { 'ide-confirm-action': choice.action },
      })).join('') + actionButton({ label: cancelLabel, variant: 'ghost', dataset: { 'ide-confirm-action': 'cancel' } });
      return runActionDialog({
        title: String(config.title || ''),
        titleId: 'ideConfirmChoiceTitle',
        bodyHtml: `<p class="ide-confirm-message">${escapeHtml(String(config.message || ''))}</p>`
          + `<div class="ide-confirm-actions">${buttons}</div>`,
        closeLabel: cancelLabel,
        actions: [...choices.map((choice) => choice.action), 'cancel'],
        onDismiss: 'cancel',
      });
    }

    function dispose() {
      if (overlay) {
        try { overlay.destroy(); } catch (_error) { /* best-effort */ }
        overlay = null;
      }
    }

    return { accept, choose, confirm, confirmClose, confirmBranchSwitch, dispose };
  }

  return { createIdeConfirmDialog };
});
