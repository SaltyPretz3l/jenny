/* renderer/shell/renderer-knowledge-folders.js
 *
 * The Knowledge folders group mounts dynamically in Settings > Tools.
 *
 * No-op when `knowledge_layer` is off (flag-off parity is a pinned
 * invariant): render() removes any previously-rendered group and returns,
 * and bind() never probes the knowledge bridge (flag-off means the
 * knowledge.* IPC handlers are not even registered).
 *
 * Registered folders flow KnowledgeService -> knowledge.json -> managed
 * sidecar config -> the knowledge_search/view/exec tools; this surface only
 * talks to `window.jennyShell.knowledge.*`.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root);
    return;
  }
  root.rendererKnowledgeFolders = factory(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  var jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  var GROUP_ID = 'knowledgeFoldersGroup';
  // MUST be card-scoped: the settings NAV items carry the same
  // data-settings-section attribute (renderer-settings-nav-utils.js) and
  // precede the cards in the DOM, so a bare attribute selector mounts the
  // group into the nav sidebar. Same scoping renderer-ollama-health.js uses.
  var TOOLS_SECTION_SELECTOR = '.settings-card[data-settings-section="tools"]';
  var CONFIRM_MODAL_ID = 'knowledge-folders-confirm-remove';

  function resolveStringUtils() {
    return (root && root.stringUtils)
      || (typeof require === 'function' ? require('../../shared/string-utils') : null)
      || {};
  }

  function resolveActionButton() {
    return (root && root.inventoryActionButton)
      || (typeof require === 'function' ? require('../inventory/action-button') : null)
      || null;
  }

  function resolveTextField() {
    return (root && root.inventoryTextField)
      || (typeof require === 'function' ? require('../inventory/text-field') : null)
      || null;
  }

  function resolveAsyncFence() {
    return (root && root.rendererAsyncFence)
      || (typeof require === 'function' ? require('../shared/async-fence') : null);
  }

  function resolveKnowledgeScope() {
    return (root && root.rendererKnowledgeScope)
      || (typeof require === 'function' ? require('./renderer-knowledge-scope') : null);
  }

  var escapeHtml = resolveStringUtils().escapeHtml || (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  // Human copy for the structured addFolder rejection reasons. Never leaks
  // the raw enum (the service's reason strings stay wire-only).
  var ADD_FOLDER_REASON_COPY = {
    sensitive_path: jt('knowledge.folderSensitive', 'That folder looks sensitive (keys, credentials, or browser data) and can’t be registered.'),
    not_a_directory: jt('knowledge.pathIsFile', 'That path points at a file, not a folder.'),
    not_found: jt('knowledge.folderNotFound', 'That folder doesn’t exist. Check the path and try again.'),
    duplicate: jt('knowledge.folderAlreadyRegistered', 'That folder is already registered.'),
    limit_reached: jt('knowledge.folderLimitReached', 'You’ve reached the folder limit. Remove one before adding another.'),
    feature_disabled: jt('knowledge.layerDisabled', 'The knowledge layer is currently turned off.'),
    invalid_path: jt('knowledge.enterAbsolutePath', 'Enter a full, absolute folder path.'),
    picker_unavailable: jt('knowledge.pickerUnavailable', 'The folder picker is unavailable right now. Type the path instead.'),
  };

  function mapAddFolderReason(reason) {
    return ADD_FOLDER_REASON_COPY[String(reason || '')]
      || jt('knowledge.registerFolderFailed', 'That folder can’t be registered right now.');
  }

  var REMOVE_FOLDER_REASON_COPY = {
    not_found: jt('knowledge.folderNoLongerRegistered', 'That folder is no longer registered.'),
    feature_disabled: jt('knowledge.layerDisabled', 'The knowledge layer is currently turned off.'),
    schema_too_new: jt('knowledge.newerVersionReadOnly', 'Knowledge folders saved by a newer Jenny version are read-only.'),
  };

  function mapRemoveFolderReason(reason) {
    return REMOVE_FOLDER_REASON_COPY[String(reason || '')]
      || jt('knowledge.removeFolderFailed', 'That folder could not be removed right now.');
  }

  function normalizeRoots(snapshot) {
    var roots = snapshot && Array.isArray(snapshot.roots) ? snapshot.roots : [];
    return roots
      .map(function (entry) {
        if (!entry || typeof entry !== 'object') {
          return null;
        }
        var id = String(entry.id || '').trim();
        var rootPath = String(entry.path || '').trim();
        if (!id || !rootPath) {
          return null;
        }
        return {
          id: id,
          path: rootPath,
          label: String(entry.label || '').trim(),
        };
      })
      .filter(Boolean);
  }

  function rootDisplayLabel(entry) {
    if (entry.label) {
      return entry.label;
    }
    var normalized = entry.path.replace(/[\\/]+$/, '');
    var separatorIndex = Math.max(normalized.lastIndexOf('\\'), normalized.lastIndexOf('/'));
    return separatorIndex >= 0 ? normalized.slice(separatorIndex + 1) : normalized;
  }

  function resolveCatalog() {
    return (root && root.rendererKnowledgeCatalog)
      || (typeof require === 'function' ? require('./renderer-knowledge-catalog') : null);
  }

  function buildRowHtml(entry, pendingRemoveId, catalog) {
    var isPending = pendingRemoveId === entry.id;
    return ''
      + '<div class="settings-field-row knowledge-folders-row" data-root-id="' + escapeHtml(entry.id) + '">'
      + '<div class="settings-field-row-text">'
      + '<span class="settings-field-label">' + escapeHtml(rootDisplayLabel(entry)) + '</span>'
      + '<p class="settings-field-description knowledge-folders-row-path">' + escapeHtml(entry.path) + '</p>'
      + (catalog ? catalog.rowSignalHtml(entry.path) : '')
      + '</div>'
      + '<div class="knowledge-folders-row-actions">'
      + resolveActionButton()({
        plain: true,
        className: 'settings-secondary knowledge-folders-remove-btn',
        label: isPending ? jt('knowledge.removing', 'Removing…') : jt('common.remove', 'Remove'),
        disabled: isPending,
        dataset: { 'knowledge-folders-action': 'remove', 'root-id': entry.id },
      })
      + '</div>'
      + '</div>';
  }

  function buildConfirmModalHtml(entry, stepModal) {
    if (!entry || !stepModal || typeof stepModal.renderStepModal !== 'function') {
      return '';
    }
    return stepModal.renderStepModal({
      id: CONFIRM_MODAL_ID,
      tone: 'danger',
      title: jt('knowledge.removeFolderTitle', 'Remove folder?'),
      summary: jt('knowledge.removeFolderSummary', 'The assistant will no longer be able to search "{path}". The folder itself is not touched.', { path: entry.path }),
      bodyHtml: '',
      actions: [
        { id: 'cancel', label: jt('common.cancel', 'Cancel'), variant: 'secondary' },
        { id: 'confirm', label: jt('common.remove', 'Remove'), variant: 'danger' },
      ],
    });
  }

  function resolveProjectLabel(state, projectId) {
    var id = String(projectId || '').trim();
    if (!id) return '';
    var projects = Array.isArray(state && state.projects) ? state.projects : [];
    for (var i = 0; i < projects.length; i += 1) {
      if (projects[i] && String(projects[i].id || '').trim() === id) {
        var name = String(projects[i].name || '').trim();
        if (name) return name;
      }
    }
    return id === 'project_general' ? jt('knowledge.generalProject', 'General') : '';
  }

  function buildGroupHtml(view, hasPicker, catalog, options) {
    var opts = options || {};
    var hasScope = opts.hasScope !== false;
    var projectLabel = hasScope ? String(opts.projectLabel || '').trim() : '';
    var controlsDisabled = !hasScope || view.addBusy;
    var actionButton = resolveActionButton();
    var descriptionText = projectLabel
      ? jt('knowledge.foldersDescriptionForProject', 'Folders the assistant can search and read with the knowledge tools in {project}.', { project: projectLabel })
      : jt('knowledge.foldersDescription', 'Folders the assistant can search and read with the knowledge tools.');
    var rowsHtml = !hasScope
      ? '<p class="settings-note">' + escapeHtml(jt('knowledge.openChatToManage', 'Open a chat or project to manage its knowledge folders. Knowledge folders are scoped per project.')) + '</p>'
      : view.roots.length
        ? view.roots.map(function (entry) {
          return buildRowHtml(entry, view.pendingRemoveId, catalog);
        }).join('')
        : '<p class="settings-note">' + escapeHtml(jt('knowledge.noFoldersRegistered', 'No folders registered yet. Registered folders become searchable by the assistant.')) + '</p>';

    var browseButtonHtml = hasPicker
      ? actionButton({
        plain: true,
        className: 'settings-secondary',
        label: jt('knowledge.browse', 'Browse…'),
        disabled: controlsDisabled,
        dataset: { 'knowledge-folders-action': 'browse' },
      })
      : '';

    return ''
      + '<div class="settings-group knowledge-folders-group' + (hasScope ? '' : ' knowledge-folders-group--disabled') + '" role="group" aria-labelledby="knowledgeFoldersHeading" id="' + GROUP_ID + '" data-scope-available="' + (hasScope ? 'true' : 'false') + '">'
      + '<h4 class="settings-group-heading" id="knowledgeFoldersHeading">' + escapeHtml(jt('knowledge.foldersHeading', 'Knowledge folders')) + '</h4>'
      + '<p class="settings-group-copy">' + escapeHtml(descriptionText) + '</p>'
      + '<div class="knowledge-folders-list">' + rowsHtml + '</div>'
      + '<div class="knowledge-folders-add-row">'
      + resolveTextField()({
        id: 'knowledgeFolderPathInput',
        placeholder: jt('knowledge.folderPathPlaceholder', 'C:\\Users\\you\\Documents\\notes'),
        value: hasScope ? (view.addInputValue || '') : '',
        disabled: controlsDisabled,
        ariaLabel: jt('knowledge.folderPathLabel', 'Folder path to register'),
        className: 'knowledge-folders-add-input',
      })
      + browseButtonHtml
      + actionButton({
        plain: true,
        className: 'settings-primary',
        label: view.addBusy ? jt('knowledge.adding', 'Adding…') : jt('knowledge.addFolder', 'Add folder'),
        disabled: controlsDisabled,
        dataset: { 'knowledge-folders-action': 'add' },
      })
      + '</div>'
      + '<div class="settings-note knowledge-folders-error" aria-live="polite">' + escapeHtml(hasScope ? (view.errorMessage || '') : '') + '</div>'
      + (hasScope && catalog ? catalog.blockHtml({ hasFolders: view.roots.length > 0 }) : '')
      + '</div>';
  }

  function createKnowledgeFoldersController(deps) {
    var d = deps || {};
    var state = d.state || {};
    var windowRef = d.windowRef || (typeof globalThis !== 'undefined' ? globalThis : {});
    var documentRef = d.documentRef || windowRef.document || null;
    var disposalFence = resolveAsyncFence().createDisposalFence();
    var appendClientLog = typeof d.appendClientLog === 'function' ? d.appendClientLog : function noop() {};
    var refreshComposerToolToggles = typeof d.refreshComposerToolToggles === 'function'
      ? d.refreshComposerToolToggles
      : function noop() {};
    var stepModal = d.stepModal
      || (root && root.inventoryStepModal)
      || (typeof require === 'function' ? require('../inventory/step-modal') : null)
      || null;

    var unsubscribeChanged = null;
    var confirmRemoveId = '';
    var bound = false;
    var lastRenderedScopeKey = null;

    function notifyComposerToolsChanged() {
      try {
        Promise.resolve(refreshComposerToolToggles()).catch(function () {});
      } catch (_error) {
        /* fail-soft */
      }
    }

    function scopeSignature(scope) {
      if (!scope) return '';
      return scope.sessionId + '\u0000' + scope.projectId + '\u0000' + resolveProjectLabel(state, scope.projectId);
    }

    var view = resolveKnowledgeScope().createKnowledgeView();
    var catalogModule = resolveCatalog();
    var catalog = catalogModule ? catalogModule.createKnowledgeCatalogController({
      state: state,
      windowRef: windowRef,
      documentRef: documentRef,
      stepModal: stepModal,
      appendClientLog: appendClientLog,
      requestRender: function () { render(); },
      isHostEnabled: function () { return isFeatureEnabled(); },
    }) : null;

    function isFeatureEnabled() {
      return true;
    }

    function knowledgeBridge() {
      return (windowRef.jennyShell && windowRef.jennyShell.knowledge) || null;
    }

    var scopeRuntime = resolveKnowledgeScope().createKnowledgeScopeRuntime({
      state: state,
      view: view,
      getBridge: knowledgeBridge,
      disposalFence: disposalFence,
      normalizeRoots: normalizeRoots,
      render: render,
      onScopeChanged: function () { confirmRemoveId = ''; },
      onSnapshotApplied: function () {
        if (confirmRemoveId && !confirmTarget()) confirmRemoveId = '';
      },
      appendClientLog: appendClientLog,
    });

    function findToolsCard() {
      if (!documentRef || typeof documentRef.querySelector !== 'function') {
        return null;
      }
      return documentRef.querySelector(TOOLS_SECTION_SELECTOR);
    }

    function removeExistingGroup() {
      var card = findToolsCard();
      var existing = card ? card.querySelector('#' + GROUP_ID) : (documentRef && documentRef.getElementById(GROUP_ID));
      if (existing && existing.parentNode) {
        existing.parentNode.removeChild(existing);
      }
    }

    function confirmTarget() {
      if (!confirmRemoveId) {
        return null;
      }
      for (var i = 0; i < view.roots.length; i += 1) {
        if (view.roots[i].id === confirmRemoveId) {
          return view.roots[i];
        }
      }
      return null;
    }

    function render() {
      if (!isFeatureEnabled()) {
        lastRenderedScopeKey = null;
        removeExistingGroup();
        return;
      }
      var scope = scopeRuntime.capture();
      if (!scope) {
        if (view.sessionId || view.projectId || view.roots.length) {
          confirmRemoveId = '';
          view.roots = [];
          view.pendingRemoveId = '';
          view.addBusy = false;
          view.addInputValue = '';
          view.errorMessage = '';
          view.sessionId = '';
          view.projectId = '';
          view.revision = null;
        }
      } else if (!scopeRuntime.isView(scope)) {
        scopeRuntime.prepare(scope);
        if (bound && !scopeRuntime.isLoading(scope)) {
          void scopeRuntime.refresh(scope);
        }
      }
      var card = findToolsCard();
      if (!card) {
        return;
      }
      // Preserve a half-typed path across re-renders (opening the Remove
      // confirm re-renders the group and would otherwise wipe the input).
      var liveInput = scope ? card.querySelector('#knowledgeFolderPathInput') : null;
      if (liveInput && !view.addBusy) {
        view.addInputValue = String(liveInput.value || '');
      }
      var bridge = knowledgeBridge();
      var hasPicker = Boolean(bridge && typeof bridge.chooseFolder === 'function');
      var projectLabel = scope ? resolveProjectLabel(state, scope.projectId) : '';
      var html = buildGroupHtml(view, hasPicker, catalog, { hasScope: Boolean(scope), projectLabel: projectLabel });
      var existing = card.querySelector('#' + GROUP_ID);
      var focusKey = scope && catalog ? catalog.captureFocus() : '';
      // First insert goes in the page grid, right after Files and documents.
      var filesHeading = existing ? null : card.querySelector('#toolsFilesHeading');
      var filesGroup = filesHeading ? filesHeading.closest('.settings-group') : null;
      if (existing) {
        existing.outerHTML = html;
      } else if (filesGroup) {
        filesGroup.insertAdjacentHTML('afterend', html);
      } else {
        card.insertAdjacentHTML('beforeend', html);
      }
      lastRenderedScopeKey = scopeSignature(scope);
      if (scope && catalog) catalog.restoreFocus(focusKey);
      renderConfirmModalIfNeeded();
    }

    function renderConfirmModalIfNeeded() {
      var existingBackdrop = documentRef && documentRef.querySelector('[data-step-modal="' + CONFIRM_MODAL_ID + '"]');
      if (existingBackdrop && existingBackdrop.parentNode) {
        existingBackdrop.parentNode.removeChild(existingBackdrop);
      }
      var target = confirmTarget();
      if (!target || !documentRef || !documentRef.body) {
        return;
      }
      var html = buildConfirmModalHtml(target, stepModal);
      if (!html) {
        return;
      }
      documentRef.body.insertAdjacentHTML('beforeend', html);
    }

    function refreshFromService(scope) {
      return scopeRuntime.refresh(scope);
    }

    function applyAddResult(result, scope) {
      if (!scopeRuntime.isCurrent(scope) || !scopeRuntime.isView(scope)) return null;
      view.addBusy = false;
      if (result && result.ok === true) {
        view.addInputValue = '';
        view.errorMessage = '';
        notifyComposerToolsChanged();
        return refreshFromService(scope);
      }
      var reason = result && result.reason;
      if (reason === 'canceled') {
        render();
        return null;
      }
      view.errorMessage = mapAddFolderReason(reason);
      if (reason === 'stale_revision') return refreshFromService(scope);
      render();
      return null;
    }

    function handleAddTyped() {
      var bridge = knowledgeBridge();
      var scope = scopeRuntime.capture();
      var input = documentRef && documentRef.getElementById('knowledgeFolderPathInput');
      var typedPath = input ? String(input.value || '').trim() : '';
      view.addInputValue = typedPath;
      if (!typedPath) {
        view.errorMessage = mapAddFolderReason('invalid_path');
        render();
        return;
      }
      if (!bridge || typeof bridge.addFolder !== 'function') {
        view.errorMessage = mapAddFolderReason('feature_disabled');
        render();
        return;
      }
      if (!scope || !scopeRuntime.isView(scope) || !Number.isSafeInteger(view.revision)) {
        if (scope) void refreshFromService(scope);
        return;
      }
      var expectedRevision = view.revision;
      view.addBusy = true;
      view.errorMessage = '';
      render();
      Promise.resolve(bridge.addFolder(scopeRuntime.payload(scope, {
        path: typedPath,
        expected_revision: expectedRevision,
      })))
        .then(disposalFence.guard(function (result) { return applyAddResult(result, scope); }))
        .catch(disposalFence.guard(function (error) {
          if (!scopeRuntime.isCurrent(scope) || !scopeRuntime.isView(scope)) return;
          view.addBusy = false;
          view.errorMessage = mapAddFolderReason('');
          appendClientLog('WARN', 'knowledge_folders.add_failed', {
            message: error && error.message ? error.message : String(error),
          });
          render();
        }));
    }

    function handleBrowse() {
      var bridge = knowledgeBridge();
      var scope = scopeRuntime.capture();
      if (!bridge || typeof bridge.chooseFolder !== 'function') {
        return;
      }
      if (!scope || !scopeRuntime.isView(scope) || !Number.isSafeInteger(view.revision)) {
        if (scope) void refreshFromService(scope);
        return;
      }
      var expectedRevision = view.revision;
      view.addBusy = true;
      view.errorMessage = '';
      render();
      Promise.resolve(bridge.chooseFolder(scopeRuntime.payload(scope, {
        expected_revision: expectedRevision,
      })))
        .then(disposalFence.guard(function (result) { return applyAddResult(result, scope); }))
        .catch(disposalFence.guard(function (error) {
          if (!scopeRuntime.isCurrent(scope) || !scopeRuntime.isView(scope)) return;
          view.addBusy = false;
          view.errorMessage = mapAddFolderReason('');
          appendClientLog('WARN', 'knowledge_folders.choose_failed', {
            message: error && error.message ? error.message : String(error),
          });
          render();
        }));
    }

    function handleRemoveClick(rootId) {
      confirmRemoveId = rootId;
      render();
    }

    function handleConfirmCancel() {
      confirmRemoveId = '';
      render();
    }

    function handleConfirmRemove() {
      var rootId = confirmRemoveId;
      confirmRemoveId = '';
      if (!rootId) {
        render();
        return;
      }
      var bridge = knowledgeBridge();
      var scope = scopeRuntime.capture();
      if (!bridge || typeof bridge.removeFolder !== 'function') {
        render();
        return;
      }
      if (!scope || !scopeRuntime.isView(scope) || !Number.isSafeInteger(view.revision)) {
        if (scope) void refreshFromService(scope);
        return;
      }
      var expectedRevision = view.revision;
      view.pendingRemoveId = rootId;
      render();
      Promise.resolve(bridge.removeFolder(scopeRuntime.payload(scope, {
        id: rootId,
        expected_revision: expectedRevision,
      })))
        .then(disposalFence.guard(function (result) {
          if (!scopeRuntime.isCurrent(scope) || !scopeRuntime.isView(scope)) return null;
          view.pendingRemoveId = '';
          if (result && result.ok === true) {
            view.errorMessage = '';
            notifyComposerToolsChanged();
            return refreshFromService(scope);
          }
          view.errorMessage = mapRemoveFolderReason(result && result.reason);
          if (result && result.reason === 'stale_revision') return refreshFromService(scope);
          render();
          return null;
        }))
        .catch(disposalFence.guard(function (error) {
          if (!scopeRuntime.isCurrent(scope) || !scopeRuntime.isView(scope)) return;
          view.pendingRemoveId = '';
          view.errorMessage = jt('knowledge.removeFolderFailed', 'That folder could not be removed right now.');
          appendClientLog('WARN', 'knowledge_folders.remove_failed', {
            message: error && error.message ? error.message : String(error),
          });
          render();
        }));
    }

    function handleClick(event) {
      var target = event && event.target;
      if (!target || typeof target.closest !== 'function') {
        return;
      }
      var actionEl = target.closest('[data-knowledge-folders-action]');
      if (actionEl) {
        var action = actionEl.getAttribute('data-knowledge-folders-action');
        if (action === 'add') {
          handleAddTyped();
        } else if (action === 'browse') {
          handleBrowse();
        } else if (action === 'remove') {
          handleRemoveClick(actionEl.getAttribute('data-root-id') || '');
        }
        return;
      }
      var stepModalAction = target.closest('[data-step-modal-action]');
      if (stepModalAction && stepModalAction.closest('[data-step-modal="' + CONFIRM_MODAL_ID + '"]')) {
        var stepAction = stepModalAction.getAttribute('data-step-modal-action');
        if (stepAction === 'confirm') {
          handleConfirmRemove();
        } else if (stepAction === 'cancel') {
          handleConfirmCancel();
        }
        return;
      }
      // Backdrop click (inside the modal's backdrop but outside the dialog
      // panel) dismisses, matching standard modal affordances.
      var backdrop = target.closest('[data-step-modal="' + CONFIRM_MODAL_ID + '"]');
      if (backdrop && confirmRemoveId && !target.closest('.inv-step-modal')) {
        handleConfirmCancel();
      }
    }

    function handleKeydown(event) {
      if (event && event.key === 'Escape' && confirmRemoveId) {
        handleConfirmCancel();
      }
    }

    function syncScope() {
      if (!isFeatureEnabled()) {
        lastRenderedScopeKey = null;
        removeExistingGroup();
        return;
      }
      var scope = scopeRuntime.capture();
      var nextKey = scopeSignature(scope);
      var card = findToolsCard();
      var mounted = Boolean(card && card.querySelector('#' + GROUP_ID));
      if (mounted && nextKey === lastRenderedScopeKey) {
        return;
      }
      render();
    }

    // Re-run after feature hydration; subscription and mounting are idempotent.
    function syncFeatureState() {
      if (!isFeatureEnabled()) {
        if (typeof unsubscribeChanged === 'function') {
          try { unsubscribeChanged(); } catch (_error) { /* ignore */ }
          unsubscribeChanged = null;
        }
        lastRenderedScopeKey = null;
        removeExistingGroup();
        if (catalog) catalog.syncFeatureState();
        return;
      }
      if (catalog) catalog.syncFeatureState();
      var bridge = knowledgeBridge();
      if (!unsubscribeChanged && bridge && typeof bridge.onChanged === 'function') {
        // Changed pushes carry the snapshot — no getState round-trip needed.
        unsubscribeChanged = bridge.onChanged(disposalFence.guard(function (snapshot) {
          scopeRuntime.applyChanged(snapshot);
          notifyComposerToolsChanged();
        }));
      }
      var scope = scopeRuntime.capture();
      if (scope) {
        refreshFromService(scope);
      } else {
        syncScope();
      }
    }

    function bind() {
      if (!documentRef || typeof documentRef.addEventListener !== 'function') {
        return;
      }
      documentRef.addEventListener('click', handleClick);
      documentRef.addEventListener('keydown', handleKeydown);
      bound = true;
      if (catalog) catalog.bind();
      syncFeatureState();
    }

    function dispose() {
      if (!disposalFence.dispose()) return;
      bound = false;
      if (catalog) catalog.dispose();
      if (typeof unsubscribeChanged === 'function') {
        try {
          unsubscribeChanged();
        } catch (_error) {
          /* ignore */
        }
        unsubscribeChanged = null;
      }
      if (documentRef && typeof documentRef.removeEventListener === 'function') {
        documentRef.removeEventListener('click', handleClick);
        documentRef.removeEventListener('keydown', handleKeydown);
      }
      lastRenderedScopeKey = null;
      removeExistingGroup();
      var backdrop = documentRef && documentRef.querySelector('[data-step-modal="' + CONFIRM_MODAL_ID + '"]');
      if (backdrop && backdrop.parentNode) {
        backdrop.parentNode.removeChild(backdrop);
      }
    }

    return {
      bind: bind,
      dispose: dispose,
      render: render,
      syncScope: syncScope,
      syncFeatureState: syncFeatureState,
      isFeatureEnabled: isFeatureEnabled,
      _view: view,
    };
  }

  return {
    createKnowledgeFoldersController: createKnowledgeFoldersController,
    mapAddFolderReason: mapAddFolderReason,
    normalizeRoots: normalizeRoots,
  };
});
