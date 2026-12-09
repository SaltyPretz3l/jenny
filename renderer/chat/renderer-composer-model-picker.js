(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root);
    return;
  }
  root.rendererComposerModelPicker = factory(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const SVG_ATTRIBUTES = 'viewBox="0 0 16 16" fill="none" stroke="currentColor" '
    + 'stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
  const EYE_GLYPH = `<svg ${SVG_ATTRIBUTES}><path d="M1.5 8s2.5-4.5 6.5-4.5S14.5 8 14.5 8s-2.5 4.5-6.5 4.5S1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/></svg>`;
  const BULB_GLYPH = `<svg ${SVG_ATTRIBUTES}><path d="M6 13h4M6.5 11a4.5 4.5 0 1 1 3 0z"/></svg>`;
  const CODE_GLYPH = `<svg ${SVG_ATTRIBUTES}><path d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5"/></svg>`;

  function resolveInventoryPrimitive(globalName, requirePath) {
    if (typeof root[globalName] === 'function') {
      return root[globalName];
    }
    if (typeof require === 'function') {
      try {
        return require(requirePath);
      } catch (_error) {
        /* unavailable */
      }
    }
    return null;
  }

  function createComposerModelPicker(deps) {
    const options = deps || {};
    const state = options.state || {};
    const reader = root.jennyModelLoadFailure || (typeof require === 'function' ? require('../shared/model-load-failure') : null);
    const documentRef = options.documentRef
      || (typeof document !== 'undefined' ? document : null);
    const inventory = options.inventory || root.inventory || {};
    const actionButton = typeof inventory.actionButton === 'function'
      ? inventory.actionButton
      : resolveInventoryPrimitive('inventoryActionButton', '../inventory/action-button');
    const textField = typeof inventory.textField === 'function'
      ? inventory.textField
      : resolveInventoryPrimitive('inventoryTextField', '../inventory/text-field');
    const popover = typeof inventory.popover === 'function'
      ? inventory.popover
      : resolveInventoryPrimitive('inventoryPopover', '../inventory/popover');
    const utils = options.utils || root.rendererComposerModelPickerUtils || {};
    const formatUtils = options.formatUtils || root.rendererModelLibraryFormatUtils || {};
    const escapeHtml = typeof actionButton?.escapeHtml === 'function'
      ? actionButton.escapeHtml
      : (value) => String(value == null ? '' : value);
    // Split view W2-2a: a second pane's picker is handed its own nodes (its
    // cloned popover, host, carriers and pill) instead of the document ids, and
    // suffixes the two ids it renders; it never becomes the module singleton.
    const domOverrides = options.dom && typeof options.dom === 'object' ? options.dom : null;
    const idSuffix = String(options.idSuffix || '').replace(/[^A-Za-z0-9_-]/g, '');
    const listId = 'composerModelPickerList' + idSuffix;

    let popoverEl = null;
    let host = null;
    let modelSelect = null;
    let effortSelect = null;
    let query = '';
    let signature = '';
    let bound = false;
    let watchedStore = null;
    let unwatchStore = null;

    // Row 144: a pinned Jenny model locks the Jenny chat's list.
    const primaryStore = () => options.primaryChatStore || root.rendererPrimaryChatStore?.peekDefaultPrimaryChatStore?.() || null;
    function pinnedModel() {
      const sessionId = typeof options.getSessionId === 'function' ? options.getSessionId() : domOverrides ? '' : state.currentSessionId;
      return utils.resolvePinnedModel?.(primaryStore()?.getSnapshot?.(), String(sessionId || '').trim()) || '';
    }
    // The store may be built after the picker.
    function watchStore() {
      const store = primaryStore();
      if (store === watchedStore) return;
      unwatchStore?.();
      watchedStore = store;
      unwatchStore = store?.subscribe?.(() => renderIfOpen()) || null;
    }

    function readCarrierInputs() {
      const pinned = pinnedModel();
      const preferredModel = pinned || String(modelSelect?.value || '').trim();
      const effort = String(effortSelect?.value || '');
      return {
        preferredModel,
        pinned,
        effort,
        effortOptions: effortSelect
          ? [...effortSelect.options].map((option) => ({
            value: option.value,
            label: option.textContent,
          }))
          : [],
        effortSupported: effortSelect?.dataset?.reasoningSupported === 'true',
        effortLocked: effortSelect?.getAttribute?.('aria-disabled') === 'true',
        backendModel: utils.resolveDefaultChatModel?.(state)?.model ?? String(state.status?.model || state.modelList?.active_model || '').trim(),
        defaultLocal: !utils.describeCloudPill?.({}, state), // row 194: "on this PC" is said only when it is true
        loadedModel: String(state.status?.model || '').trim(),
      };
    }

    function glyph(enabled, label, svg) {
      if (!enabled) return '';
      const safeLabel = escapeHtml(label);
      return `<span class="composer-model-picker-glyph" role="img" title="${safeLabel}" aria-label="${safeLabel}">${svg}</span>`;
    }

    function nameHtml(family, tagText, hint) {
      return '<span class="composer-model-picker-name">'
        + `<span class="composer-model-picker-family">${escapeHtml(family)}</span>`
        + `<span class="composer-model-picker-tag">${escapeHtml(tagText)}</span>`
        + (hint ? `<span class="composer-model-picker-hint">${escapeHtml(hint)}</span>` : '')
        + '</span>';
    }

    function metaHtml(entry) {
      const source = entry || {};
      let size = '';
      if (Number(source.sizeBytes) > 0) {
        const sizeDetails = [source.parameterSize, source.quantizationLevel]
          .map((value) => String(value || ''))
          .filter(Boolean);
        const sizeTitle = sizeDetails.length
          ? ` title="${escapeHtml(sizeDetails.join(' · '))}"`
          : '';
        size = `<span class="composer-model-picker-size"${sizeTitle}>${escapeHtml(formatUtils.formatHumanSize(source.sizeBytes))}</span>`;
      }
      const loaded = source.loaded
        ? '<span class="composer-model-picker-loaded status-dot status-dot--ok" role="img" title="' + escapeHtml(jt('composer.modelPicker.loadedNow', 'Loaded now')) + '" aria-label="' + escapeHtml(jt('composer.modelPicker.loadedNow', 'Loaded now')) + '"></span>'
        : '';
      const check = source.selected
        ? '<span class="composer-model-picker-check" aria-hidden="true">&#10003;</span>'
        : '';
      return '<span class="composer-model-picker-meta">'
        + glyph(source.vision, jt('composer.modelPicker.vision', 'Vision'), EYE_GLYPH)
        + glyph(source.thinking, jt('composer.modelPicker.thinking', 'Thinking'), BULB_GLYPH)
        + glyph(source.insert, jt('composer.modelPicker.codeCompletion', 'Code completion'), CODE_GLYPH)
        + size + loaded + check
        + '</span>';
    }

    function modelOptionHtml(entry, preferredModel, locked, pinned) {
      const selected = entry.id === preferredModel;
      const tagText = entry.tag
        ? `${entry.engineHint === 'huggingface' ? ' · ' : ':'}${entry.tag}`
        : '';
      const title = entry.retained
        ? jt('composer.modelPicker.notInCatalog', '{model} — not in the current catalog', { model: entry.id })
        : entry.available
          ? entry.id + (entry.org ? ` (${entry.org})` : '')
          : jt('composer.modelPicker.unavailable', '{model} — unavailable{reason}', { model: entry.id, reason: entry.reason ? `: ${entry.reason}` : '' });
      return actionButton({
        plain: true,
        role: 'option',
        className: 'composer-model-picker-option'
          + (selected ? ' is-active' : '')
          + (!entry.available ? ' is-unavailable' : ''),
        ariaSelected: selected,
        disabled: locked || !entry.available || Boolean(pinned && !selected),
        dataset: { 'picker-model': entry.id },
        title,
        trustedHtml: nameHtml(entry.family, tagText, entry.hint) + metaHtml({ ...entry, selected }),
      });
    }

    function thinkingHtml(inputs, defaultEffortHint) {
      if (!inputs.effortSupported || inputs.effortOptions.length <= 1) return '';
      const segments = inputs.effortOptions.map((option) => {
        const active = option.value === inputs.effort;
        const title = option.value === 'default'
          ? (defaultEffortHint && defaultEffortHint !== 'default'
            ? jt('composer.modelPicker.modelDefaultWithEffort', 'Model default ({effort})', { effort: utils.effortSegmentLabel(defaultEffortHint) })
            : jt('composer.modelPicker.modelDefault', 'Model default'))
          : jt('composer.modelPicker.thinkingValue', 'Thinking: {effort}', { effort: option.label });
        return actionButton({
          plain: true,
          role: 'radio',
          className: `composer-model-picker-segment${active ? ' is-active' : ''}`,
          disabled: inputs.effortLocked,
          dataset: { 'picker-effort': option.value },
          title,
          trustedHtml: escapeHtml(utils.effortSegmentLabel(option.value, option.label)),
        });
      }).join('');
      return '<div class="composer-model-picker-thinking">'
        + '<span class="composer-model-picker-thinking-label">' + escapeHtml(jt('composer.modelPicker.thinking', 'Thinking')) + '</span>'
        + '<div class="composer-model-picker-segments" role="radiogroup" aria-label="' + escapeHtml(jt('composer.modelPicker.thinkingEffort', 'Thinking effort')) + '">'
        + segments
        + '</div></div>';
    }

    function render() {
      if (!host || !modelSelect || !effortSelect
          || typeof actionButton !== 'function'
          || typeof textField !== 'function'
          || typeof utils.groupCatalogEntries !== 'function'
          || typeof utils.filterGroups !== 'function'
          || typeof formatUtils.canonicalOllamaTag !== 'function'
          || typeof formatUtils.formatHumanSize !== 'function') {
        return;
      }

      const inputs = readCarrierInputs();
      const models = Array.isArray(state.modelList?.data) ? state.modelList.data : [];
      const locked = modelSelect.getAttribute('aria-disabled') === 'true';
      const groups = utils.groupCatalogEntries(models, {
        loadedModel: inputs.loadedModel,
        canonicalize: formatUtils.canonicalOllamaTag,
      });
      const totalCount = groups.reduce((total, group) => total + group.entries.length, 0);
      const allEntries = groups.flatMap((group) => group.entries);
      // The carrier keeps a session's saved model even when the refreshed
      // catalog no longer lists it (buildModelOptionsArray appends it as
      // "(selected)"); the visible list must show that authoritative value.
      const retainedEntry = inputs.preferredModel
        && !allEntries.some((entry) => entry.id === inputs.preferredModel)
        ? {
          ...utils.normalizeCatalogEntry(inputs.preferredModel, {
            loadedModel: inputs.loadedModel,
            canonicalize: formatUtils.canonicalOllamaTag,
          }),
          retained: true,
        }
        : null;
      const defaultEffortHint = allEntries
        .find((entry) => entry.id === inputs.preferredModel)?.defaultReasoningEffort || '';
      const visibleGroups = utils.filterGroups(groups, query);
      const visibleEntries = visibleGroups.flatMap((group) => group.entries);
      const nextSignature = [
        inputs.preferredModel,
        inputs.backendModel,
        inputs.loadedModel,
        String(locked),
        String(inputs.effortLocked),
        String(inputs.effortSupported),
        inputs.pinned,
        inputs.effort,
        defaultEffortHint,
        inputs.effortOptions.map((option) => `${option.value}=${option.label}`).join('|'),
        query,
        String(totalCount),
        groups.map((group) => group.key).join('|'),
        retainedEntry ? `retained:${retainedEntry.loaded}` : '',
        ...visibleEntries.map((entry) => (
          `${entry.id}|${entry.group.key}|${entry.available}|${entry.reason}|${entry.loaded}|`
            + `${entry.sizeBytes}|${entry.parameterSize}|${entry.quantizationLevel}|`
            + `${entry.defaultReasoningEffort}|${entry.vision}${entry.thinking}${entry.insert}|`
            + `${entry.group.label}|${entry.hint}`
        )),
      ].join('\u0000');
      if (nextSignature === signature) return;

      const focusKey = focusedPickerKey();
      const backendLoaded = Boolean(inputs.loadedModel && inputs.backendModel)
        && formatUtils.canonicalOllamaTag(inputs.loadedModel)
          === formatUtils.canonicalOllamaTag(inputs.backendModel);
      const defaultTitle = inputs.backendModel && inputs.defaultLocal
        ? jt('composer.modelPicker.defaultOnThisPcTitle', 'Your default model on this PC ({model}). Change it in Settings › Models.', { model: inputs.backendModel })
        : inputs.backendModel ? jt('composer.modelPicker.useBackendDefaultWithModel', 'Use the backend default model ({model})', { model: inputs.backendModel }) : jt('composer.modelPicker.useBackendDefault', 'Use the backend default model');
      const defaultSelected = inputs.preferredModel === '';
      const defaultOption = inputs.pinned ? '' : actionButton({
        plain: true,
        role: 'option',
        className: `composer-model-picker-option${defaultSelected ? ' is-active' : ''}`,
        ariaSelected: defaultSelected,
        disabled: locked,
        dataset: { 'picker-model': '' },
        title: defaultTitle,
        trustedHtml: nameHtml(jt('composer.modelPicker.defaultModel', 'Default'), inputs.backendModel ? ` · ${utils.splitModelId(inputs.backendModel).family}` : '',
          inputs.backendModel && inputs.defaultLocal ? jt('composer.modelPicker.onThisPc', 'on this PC') : '')
          + metaHtml({ loaded: backendLoaded, selected: defaultSelected }),
      });
      const search = totalCount > 8
        ? '<div class="composer-model-picker-search">'
          + textField({
            id: `composerModelPickerSearch${idSuffix}`,
            value: query,
            placeholder: jt('composer.modelPicker.searchPlaceholder', 'Search models'),
            ariaLabel: jt('composer.modelPicker.searchPlaceholder', 'Search models'),
            className: 'composer-model-picker-search-field',
            dataset: { 'picker-search': '1' },
          })
          + '</div>'
        : '';
      const showGroups = groups.length > 1;
      const catalogOptions = visibleGroups.map((group, index) => utils.groupSectionHtml(group,
        group.entries.map((entry) => modelOptionHtml(entry, inputs.preferredModel, locked, inputs.pinned)).join(''),
        { showHeading: showGroups, id: `${listId}-g${index}`, escapeHtml })).join('');
      const empty = query && visibleEntries.length === 0
        ? '<div class="composer-model-picker-empty" role="note">' + escapeHtml(jt('composer.modelPicker.noMatches', 'No models match')) + '</div>'
        : '';
      const retainedOption = retainedEntry
        ? modelOptionHtml(retainedEntry, inputs.preferredModel, locked, inputs.pinned)
        : '';

      const pinnedLink = jt('composer.modelPicker.pinnedLink', 'Change in Settings');
      const footer = inputs.pinned
        ? '<div class="inv-popover-footer composer-model-picker-pinned"><span>' + escapeHtml(jt('composer.modelPicker.pinnedNote', "Jenny's model is pinned in Settings.")) + '</span>'
          + actionButton({ plain: true, dataset: { 'picker-open-settings': '1' }, title: pinnedLink, trustedHtml: escapeHtml(pinnedLink) }) + '</div>'
        : '<div class="inv-popover-footer">' + escapeHtml(jt('composer.modelPicker.chatDefaultsHint', 'Applies to this chat. Defaults live in Settings.')) + '</div>';
      host.innerHTML = search
        + `<div class="composer-model-picker-list${inputs.pinned ? ' is-pinned' : ''}"${inputs.pinned ? ' aria-disabled="true"' : ''} role="listbox" id="${listId}">`
        + defaultOption + retainedOption + catalogOptions + empty
        + '</div>'
        + thinkingHtml(inputs, defaultEffortHint)
        + footer;
      host.querySelector(`#${listId}`)?.setAttribute('aria-label', jt('composer.modelPicker.modelLabel', 'Model'));
      signature = nextSignature;

      const searchInput = host.querySelector('[data-picker-search]');
      if (searchInput) {
        searchInput.setAttribute('aria-controls', listId);
        searchInput.setAttribute('autocomplete', 'off');
      }
      host.querySelectorAll('.composer-model-picker-option.is-unavailable, .composer-model-picker-option[disabled]').forEach((button) => {
        button.setAttribute('aria-disabled', 'true');
      });
      host.querySelectorAll('[data-picker-effort]').forEach((button) => {
        button.setAttribute(
          'aria-checked',
          button.dataset.pickerEffort === inputs.effort ? 'true' : 'false'
        );
      });
      restorePickerFocus(focusKey);
    }

    // A rebuild replaces every node; remember which control had focus by
    // identity (not element) so a render mid-keyboard-navigation or during a
    // save round-trip does not drop focus to <body>.
    function focusedPickerKey() {
      const active = documentRef.activeElement;
      if (!active || !host.contains(active) || typeof active.matches !== 'function') return null;
      if (active.matches('[data-picker-search]')) return { type: 'search' };
      if (active.matches('[data-picker-model]')) return { type: 'model', id: active.dataset.pickerModel };
      if (active.matches('[data-picker-effort]')) return { type: 'effort', value: active.dataset.pickerEffort };
      return null;
    }

    function restorePickerFocus(focusKey) {
      if (!focusKey) return;
      if (focusKey.type === 'search') {
        const searchInput = host.querySelector('[data-picker-search]');
        if (searchInput) {
          searchInput.focus();
          const caret = searchInput.value.length;
          searchInput.setSelectionRange?.(caret, caret);
        }
        return;
      }
      const selector = focusKey.type === 'model' ? '[data-picker-model]' : '[data-picker-effort]';
      const wanted = focusKey.type === 'model' ? focusKey.id : focusKey.value;
      const target = [...host.querySelectorAll(selector)].find((button) => (
        (focusKey.type === 'model' ? button.dataset.pickerModel : button.dataset.pickerEffort) === wanted
      ));
      target?.focus?.();
    }

    function syncPill() {
      const pill = domOverrides ? domOverrides.pill || null : documentRef?.getElementById?.('composerModelPill');
      if (!pill || !modelSelect || !effortSelect
          || typeof utils.formatComposerModelPillLabel !== 'function'
          || typeof utils.buildPillTitle !== 'function'
          || typeof formatUtils.canonicalOllamaTag !== 'function') {
        return;
      }
      watchStore();
      const inputs = readCarrierInputs();
      const cloud = utils.describeCloudPill?.(inputs, state) || null; // row 192 C14: cloud models are marked
      const label = cloud ? cloud.label : utils.formatComposerModelPillLabel(inputs);
      const labelEl = pill.querySelector('.inv-chip-label');
      if (labelEl && labelEl.textContent !== label) labelEl.textContent = label;
      const pin = pill.querySelector('.composer-model-pill-pin');
      if (inputs.pinned && !pin) pill.appendChild(Object.assign(documentRef.createElement('span'), { className: 'composer-model-pill-pin', textContent: jt('composer.modelPicker.pinned', 'Pinned') }));
      else if (!inputs.pinned && pin) pin.remove();
      const title = cloud ? cloud.title : utils.buildPillTitle(inputs);
      const ariaLabel = jt('composer.modelPicker.pillAriaLabel', 'Model and reasoning effort. {title}', { title: cloud ? cloud.ariaTitle : title });
      if (pill.getAttribute('title') !== title) pill.setAttribute('title', title);
      if (pill.getAttribute('aria-label') !== ariaLabel) pill.setAttribute('aria-label', ariaLabel);

      const resolvedModel = inputs.preferredModel || inputs.backendModel;
      const failure = reader?.readModelLoadFailure(state.backend);
      const isFailed = Boolean(resolvedModel && failure)
        && formatUtils.canonicalOllamaTag(resolvedModel) === formatUtils.canonicalOllamaTag(failure.model);
      const isLoaded = Boolean(resolvedModel && inputs.loadedModel)
        && formatUtils.canonicalOllamaTag(resolvedModel)
          === formatUtils.canonicalOllamaTag(inputs.loadedModel);
      utils.syncCloudMark?.(pill, cloud);
      let dot = pill.querySelector('.composer-model-pill-dot');
      if (isFailed || (isLoaded && !cloud)) { // a cloud model's icon takes the loaded dot's place
        if (!dot) { dot = documentRef.createElement('span'); dot.setAttribute('aria-hidden', 'true'); }
        dot.className = 'composer-model-pill-dot status-dot status-dot--' + (isFailed ? 'error' : 'ok');
        if (pill.firstChild !== dot) pill.insertBefore(dot, pill.firstChild);
      } else if (dot) {
        dot.remove();
      }
    }

    function renderIfOpen() {
      syncPill();
      if (popoverEl && typeof popover?.isOpen === 'function' && popover.isOpen(popoverEl)) {
        render();
      }
    }

    function hasSelectOption(select, value) {
      return [...select.options].some((option) => option.value === value);
    }

    function dispatchChange(select) {
      const EventCtor = select.ownerDocument?.defaultView?.Event;
      if (typeof EventCtor === 'function') {
        select.dispatchEvent(new EventCtor('change', { bubbles: true }));
      }
    }

    function handleClick(event) {
      const target = event.target;
      if (!target || typeof target.closest !== 'function') return;
      if (target.closest('[data-picker-open-settings]')) {
        primaryStore()?.openSettings?.('model');
        popover.close(popoverEl);
        return;
      }
      const modelButton = target.closest('[data-picker-model]');
      if (modelButton) {
        if (modelButton.disabled || modelSelect.getAttribute('aria-disabled') === 'true') return;
        if (pinnedModel()) { popover.close(popoverEl, { restoreFocus: true }); return; }
        const id = modelButton.dataset.pickerModel;
        const preferredModel = String(modelSelect.value || '').trim();
        if (id === preferredModel) {
          popover.close(popoverEl, { restoreFocus: true });
          return;
        }
        if (!hasSelectOption(modelSelect, id)) return;
        modelSelect.value = id;
        dispatchChange(modelSelect);
        popover.close(popoverEl, { restoreFocus: true });
        return;
      }

      const effortButton = target.closest('[data-picker-effort]');
      if (!effortButton || effortButton.disabled
          || effortSelect.getAttribute('aria-disabled') === 'true') return;
      const value = effortButton.dataset.pickerEffort;
      if (effortSelect.value !== value && hasSelectOption(effortSelect, value)) {
        effortSelect.value = value;
        dispatchChange(effortSelect);
      }
      // Patch the segments in place: rebuilding host.innerHTML here would
      // detach the clicked button while its click is still bubbling, and the
      // inventory click-away handler would then read it as an outside click.
      host.querySelectorAll('[data-picker-effort]').forEach((button) => {
        const active = button.dataset.pickerEffort === effortSelect.value;
        button.classList.toggle('is-active', active);
        button.setAttribute('aria-checked', active ? 'true' : 'false');
      });
    }

    function handleInput(event) {
      if (!event.target?.matches?.('[data-picker-search]')) return;
      query = event.target.value;
      render();
    }

    function handleKeydown(event) {
      if (event.key === 'Escape') return;
      const searchInput = event.target?.matches?.('[data-picker-search]');
      const modelButton = event.target?.closest?.('[data-picker-model]');
      const effortButton = event.target?.closest?.('[data-picker-effort]');
      const modelOptions = [...host.querySelectorAll('[data-picker-model]:not([disabled])')];

      if (searchInput && event.key === 'ArrowDown') {
        modelOptions[0]?.focus?.();
        event.preventDefault();
        return;
      }
      if (searchInput && event.key === 'Enter') {
        const firstModel = modelOptions.find((button) => button.dataset.pickerModel !== '')
          || modelOptions[0];
        firstModel?.click?.();
        event.preventDefault();
        return;
      }
      if (modelButton) {
        if (event.key === 'Enter' || event.key === ' ') {
          modelButton.click();
          event.preventDefault();
          return;
        }
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)
            || !modelOptions.length) return;
        const currentIndex = modelOptions.indexOf(modelButton);
        if (currentIndex < 0) return;
        let nextIndex;
        if (event.key === 'ArrowDown') nextIndex = (currentIndex + 1) % modelOptions.length;
        else if (event.key === 'ArrowUp') {
          nextIndex = (currentIndex - 1 + modelOptions.length) % modelOptions.length;
        } else if (event.key === 'Home') nextIndex = 0;
        else nextIndex = modelOptions.length - 1;
        modelOptions[nextIndex].focus();
        event.preventDefault();
        return;
      }
      if (effortButton && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
        const segments = [...host.querySelectorAll('[data-picker-effort]:not([disabled])')];
        const currentIndex = segments.indexOf(effortButton);
        if (currentIndex < 0 || !segments.length) return;
        const offset = event.key === 'ArrowRight' ? 1 : -1;
        segments[(currentIndex + offset + segments.length) % segments.length].click();
        event.preventDefault();
      }
    }

    // Opening on an unavailable catalog ("Managed sidecar is not ready yet.")
    // re-reads it once instead of listing only Default until a reload; the
    // app refresher (renderer-snapshot-refresh.js) owns the read and backoff.
    function refreshCatalogIfUnavailable() {
      const refresh = typeof options.refreshModelsIfUnavailable === 'function'
        ? options.refreshModelsIfUnavailable
        : root.rendererSnapshotRefresh?.instance?.refreshModelsIfUnavailable;
      if (typeof refresh !== 'function') return;
      Promise.resolve(refresh()).then((refreshed) => {
        if (refreshed === true && bound) renderIfOpen();
      }, () => {});
    }

    // The open menu's height limit follows the window while it is open (a resize moves the pill it hangs from).
    const watchRoom = utils.menuRoomWatcher?.(documentRef?.defaultView, () => popoverEl) || (() => {});

    function handlePopoverToggle(event) {
      if (event.detail?.id !== 'composer-model') return;
      watchRoom(event.detail.open === true);
      if (event.detail.open === true) {
        refreshCatalogIfUnavailable();
        render();
        const searchInput = host.querySelector('[data-picker-search]');
        const activeOption = host.querySelector('.composer-model-picker-option.is-active');
        const firstOption = host.querySelector('[data-picker-model]:not([disabled])');
        (searchInput || activeOption || firstOption)?.focus?.();
        return;
      }
      if (event.detail.open === false) {
        query = '';
        render();
      }
    }

    function bind() {
      if (bound || !documentRef) return;
      popoverEl = domOverrides ? domOverrides.popover || null : documentRef.getElementById('composerModelPopover');
      if (!popoverEl) return;
      host = (domOverrides && domOverrides.host) || popoverEl.querySelector('[data-composer-model-picker]');
      if (!host) {
        host = documentRef.createElement('div');
        host.className = 'composer-model-picker';
        host.setAttribute('data-composer-model-picker', '');
        popoverEl.insertBefore(host, popoverEl.firstChild);
      }
      modelSelect = domOverrides ? domOverrides.modelSelect || null : documentRef.getElementById('composerModelSelect');
      effortSelect = domOverrides ? domOverrides.effortSelect || null : documentRef.getElementById('composerEffortSelect');
      host.addEventListener('click', handleClick);
      host.addEventListener('keydown', handleKeydown);
      host.addEventListener('input', handleInput);
      popoverEl.addEventListener('inv-popover-toggle', handlePopoverToggle);
      watchStore();
      bound = true;
    }

    function dispose() {
      unwatchStore?.();
      unwatchStore = watchedStore = null;
      if (bound) {
        host.removeEventListener('click', handleClick);
        host.removeEventListener('keydown', handleKeydown);
        host.removeEventListener('input', handleInput);
        popoverEl.removeEventListener('inv-popover-toggle', handlePopoverToggle);
        watchRoom(false);
      }
      bound = false;
      if (root.rendererComposerModelPicker?.instance === instance) {
        root.rendererComposerModelPicker.instance = null;
      }
      if (moduleApi.instance === instance) moduleApi.instance = null;
    }

    const instance = { bind, render, renderIfOpen, syncPill, dispose };
    if (domOverrides) return instance;
    moduleApi.instance = instance;
    if (!root.rendererComposerModelPicker) root.rendererComposerModelPicker = moduleApi;
    root.rendererComposerModelPicker.instance = instance;
    return instance;
  }

  const moduleApi = { createComposerModelPicker };
  return moduleApi;
});
