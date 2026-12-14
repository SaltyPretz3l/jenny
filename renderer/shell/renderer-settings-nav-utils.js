/* renderer/shell/renderer-settings-nav-utils.js — Discord-style settings sidebar navigation. */
/* global window */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-settings-search'));
    return;
  }
  root.rendererSettingsNavUtils = factory(root.rendererSettingsSearch);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (settingsSearch) {

  var sectionRegistry = (typeof globalThis !== 'undefined' && globalThis.rendererSettingsSectionRegistry)
    || (typeof require === 'function' ? require('./renderer-settings-section-registry') : null)
    || {};
  var searchUtils = settingsSearch
    || (typeof globalThis !== 'undefined' && globalThis.rendererSettingsSearch)
    || (typeof require === 'function' ? require('./renderer-settings-search') : null)
    || {};
  var STORAGE_KEY = sectionRegistry.SETTINGS_STORAGE_KEY || 'jenny.settings.activeSection';
  var DEFAULT_SECTION = sectionRegistry.DEFAULT_SETTINGS_SECTION || 'models';
  var escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  function createSettingsNavController(deps) {
    var state = deps.state;
    var settingsNav = deps.settingsNav;
    var settingsContentScroll = deps.settingsContentScroll;
    var onSectionChange = deps.onSectionChange || null;
    var beforeSectionChange = typeof deps.beforeSectionChange === 'function'
      ? deps.beforeSectionChange : null;
    var appendClientLog = typeof deps.appendClientLog === 'function'
      ? deps.appendClientLog
      : function noopAppendClientLog() {};
    var sectionPicker = settingsNav ? settingsNav.querySelector('#settingsNavPicker') : null;
    var bound = false;
    var navItemCache = null;
    var cardCache = null;
    var searchController = (searchUtils && typeof searchUtils.createSettingsSearchController === 'function')
      ? searchUtils.createSettingsSearchController({
        settingsNav: settingsNav,
        navigateToSection: function (sectionId) {
          return setActiveSection(sectionId);
        },
        getNavItems: function () { return getAllNavItems(); },
        getSectionRefreshPromise: typeof deps.getSectionRefreshPromise === 'function' ? deps.getSectionRefreshPromise : null,
      })
      : null;
    var pageIndex = createSettingsPageIndex({
      scroller: settingsContentScroll,
      getActiveCard: function () {
        return settingsContentScroll.querySelector('.settings-card.settings-section-active');
      },
    });

    function isVisibleNode(node) {
      return Boolean(node)
        && !node.hidden
        && !node.classList.contains('hidden')
        && !node.closest('[hidden]');
    }

    // The search box filters the rail with this class (display:none); a filtered
    // item is out of keyboard reach and out of the picker too.
    function isSearchHidden(item) {
      return item.classList.contains('settings-nav-item-search-hidden');
    }

    function getSectionNavItem(sectionId) {
      var id = String(sectionId || '').trim();
      if (!id || !settingsNav) {
        return null;
      }
      return settingsNav.querySelector('[data-settings-section="' + id + '"]');
    }

    function resolveSectionId(sectionId) {
      // Merged sections resolve through the registry first, while empty or unknown
      // identifiers resolve to the default section.
      var id = typeof sectionRegistry.normalizeSettingsSectionId === 'function'
        ? sectionRegistry.normalizeSettingsSectionId(sectionId)
        : (String(sectionId || '').trim() || DEFAULT_SECTION);
      var item = getSectionNavItem(id);
      if (!item) {
        return DEFAULT_SECTION;
      }
      // A dev-only or feature-flagged item that is hidden resolves to the default section.
      if ((item.getAttribute('data-dev-only') === 'true' || item.hasAttribute('data-feature-flag')) && (
        item.hidden || item.classList.contains('hidden')
      )) {
        return DEFAULT_SECTION;
      }
      return id;
    }

    function syncSectionPicker() {
      if (!sectionPicker) return;
      [].forEach.call(sectionPicker.options, function (option) {
        var item = getSectionNavItem(option.value);
        option.hidden = !isVisibleNode(item) || isSearchHidden(item);
        option.disabled = option.hidden;
      });
      sectionPicker.value = resolveSectionId(state.ui.activeSettingsSection);
    }

    function handleSectionPickerChange() {
      setActiveSection(sectionPicker.value);
      syncSectionPicker();
      // Arrowing the picker changes the page on every step, and the new page takes
      // focus for its heading a frame later; queued behind that, the picker keeps it.
      window.requestAnimationFrame(function () {
        sectionPicker.focus({ preventScroll: true });
      });
    }

    function getAllNavItems() {
      if (!settingsNav) {
        return [];
      }
      if (!navItemCache) {
        navItemCache = [].slice.call(settingsNav.querySelectorAll('[data-settings-section]'));
      }
      return navItemCache.filter(function (item) {
        return isVisibleNode(item);
      });
    }

    function getAllCards() {
      if (!settingsContentScroll) {
        return [];
      }
      if (!cardCache) {
        cardCache = [].slice.call(settingsContentScroll.querySelectorAll('.settings-card[data-settings-section]'));
      }
      return cardCache.filter(function (card) {
        return isVisibleNode(card);
      });
    }

    function setActiveSection(sectionId) {
      var previousSectionId = state.ui.activeSettingsSection;
      var id = resolveSectionId(sectionId);
      if (id !== previousSectionId && beforeSectionChange && beforeSectionChange(id, previousSectionId) === false) {
        return false;
      }
      state.ui.activeSettingsSection = id;
      syncSectionPicker();

      var navItems = getAllNavItems();
      var activeNavItem = null;
      for (var i = 0; i < navItems.length; i++) {
        var item = navItems[i];
        var isActive = item.getAttribute('data-settings-section') === id;
        item.classList.toggle('active', isActive);
        item.setAttribute('aria-selected', String(isActive));
        item.setAttribute('tabindex', isActive ? '0' : '-1');
        if (isActive) activeNavItem = item;
      }
      var contentPanel = settingsContentScroll && settingsContentScroll.closest
        ? settingsContentScroll.closest('#settingsContentPanel')
        : null;
      if (contentPanel && activeNavItem && activeNavItem.id) {
        contentPanel.setAttribute('aria-labelledby', activeNavItem.id);
      }

      var activeCard = null;
      var cards = getAllCards();
      for (var j = 0; j < cards.length; j++) {
        var cardSectionId = cards[j].getAttribute('data-settings-section');
        cards[j].classList.toggle('settings-section-active', cardSectionId === id);
        if (cardSectionId === id) {
          activeCard = cards[j];
        }
      }

      if (settingsContentScroll) {
        settingsContentScroll.scrollTop = 0;
      }
      pageIndex.refresh();

      try {
        localStorage.setItem(STORAGE_KEY, id);
      } catch (error) {
        appendClientLog('WARN', 'settings.active_section_persist_failed', {
          section: id,
          message: error.message || String(error),
        });
      }

      if (id !== previousSectionId) {
        // Wait one frame: the active card just transitioned display:none→block
        // and isn't focusable yet. Re-check the active section inside the
        // callback so a rapid switch doesn't steal focus into a stale card.
        if (activeCard) {
          var heading = activeCard.querySelector('h3');
          if (heading) {
            window.requestAnimationFrame(function () {
              if (state.ui.activeSettingsSection === id) {
                heading.focus({ preventScroll: true });
              }
            });
          }
        }
        if (onSectionChange) {
          onSectionChange(id, previousSectionId);
        }
      }
      return id;
    }

    function restoreActiveSection() {
      var stored = DEFAULT_SECTION;
      try {
        stored = localStorage.getItem(STORAGE_KEY) || DEFAULT_SECTION;
      } catch (_) { /* storage blocked */ }

      setActiveSection(resolveSectionId(stored));
    }

    function focusNavItem(sectionId) {
      var targetId = resolveSectionId(sectionId);
      if (!targetId || !settingsNav) {
        return;
      }
      window.requestAnimationFrame(function () {
        var target = getSectionNavItem(targetId);
        if (isVisibleNode(target)) {
          target.focus();
        }
      });
    }

    function handleSettingsNavKeydown(event) {
      if (event.target === sectionPicker) return;
      var currentItem = event.target.closest('[data-settings-section]');
      if (!currentItem || !settingsNav) {
        return;
      }
      var items = getAllNavItems().filter(function (item) { return !isSearchHidden(item); });
      if (!items.length) {
        return;
      }
      var currentIndex = Math.max(items.indexOf(currentItem), 0);
      var nextIndex;

      if (event.key === 'ArrowDown') {
        nextIndex = (currentIndex + 1) % items.length;
      } else if (event.key === 'ArrowUp') {
        nextIndex = (currentIndex - 1 + items.length) % items.length;
      } else if (event.key === 'Home') {
        nextIndex = 0;
      } else if (event.key === 'End') {
        nextIndex = items.length - 1;
      } else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        setActiveSection(currentItem.getAttribute('data-settings-section'));
        focusNavItem(currentItem.getAttribute('data-settings-section'));
        return;
      } else {
        return;
      }

      event.preventDefault();
      var nextItem = items[nextIndex];
      if (!nextItem) {
        return;
      }
      setActiveSection(nextItem.getAttribute('data-settings-section'));
      focusNavItem(nextItem.getAttribute('data-settings-section'));
    }

    function handleSettingsNavClick(event) {
      var navItem = event.target.closest('[data-settings-section]');
      if (!navItem) {
        return;
      }
      setActiveSection(navItem.getAttribute('data-settings-section'));
    }

    function bind() {
      if (!settingsNav || bound) {
        return;
      }
      bound = true;
      navItemCache = [].slice.call(settingsNav.querySelectorAll('[data-settings-section]'));
      cardCache = settingsContentScroll
        ? [].slice.call(settingsContentScroll.querySelectorAll('.settings-card[data-settings-section]'))
        : [];
      for (var k = 0; k < navItemCache.length; k++) {
        var sectionId = navItemCache[k].getAttribute('data-settings-section');
        if (!navItemCache[k].id && sectionId) {
          navItemCache[k].id = 'settingsNav-' + sectionId;
        }
        if (!navItemCache[k].hasAttribute('aria-controls')) {
          navItemCache[k].setAttribute('aria-controls', 'settingsContentPanel');
        }
        if (!navItemCache[k].hasAttribute('aria-keyshortcuts')) {
          navItemCache[k].setAttribute('aria-keyshortcuts', 'ArrowUp ArrowDown Home End Enter');
        }
      }
      // Make each section's h3 programmatically focusable so setActiveSection
      // can move focus to it for screen-reader announcement on switch.
      for (var c = 0; c < cardCache.length; c++) {
        var heading = cardCache[c].querySelector('h3');
        if (heading && !heading.hasAttribute('tabindex')) {
          heading.setAttribute('tabindex', '-1');
        }
      }
      syncSectionPicker();
      sectionPicker?.addEventListener('change', handleSectionPickerChange);
      // A page can be gated on or off while Settings is open; the picker re-reads the rail as it opens.
      sectionPicker?.addEventListener('pointerdown', syncSectionPicker);
      sectionPicker?.addEventListener('focus', syncSectionPicker);
      settingsNav.addEventListener('keydown', handleSettingsNavKeydown);
      settingsNav.addEventListener('click', handleSettingsNavClick);
      searchController?.bind?.();
    }

    function dispose() {
      if (!settingsNav || !bound) {
        return;
      }
      bound = false;
      navItemCache = null;
      cardCache = null;
      sectionPicker?.removeEventListener('change', handleSectionPickerChange);
      sectionPicker?.removeEventListener('pointerdown', syncSectionPicker);
      sectionPicker?.removeEventListener('focus', syncSectionPicker);
      settingsNav.removeEventListener('keydown', handleSettingsNavKeydown);
      settingsNav.removeEventListener('click', handleSettingsNavClick);
      searchController?.dispose?.();
      pageIndex.dispose();
    }

    return {
      resolveSectionId: resolveSectionId,
      setActiveSection: setActiveSection,
      restoreActiveSection: restoreActiveSection,
      revealSetting: function (fieldId) { return Boolean(searchController && searchController.revealSetting(fieldId)); },
      bind: bind,
      dispose: dispose,
    };
  }

  /*
   * "On this page": a plain list of the active page's groups beside the content
   * (styles/settings-page-grid.css decides where and when it shows). Built for a
   * page with PAGE_INDEX_MIN_ENTRIES groups or more; a page that renders late (a
   * lazy section) or shows and hides a group is picked up by the observer.
   */
  var PAGE_INDEX_MIN_ENTRIES = 4;
  var PAGE_INDEX_GROUPS = '.settings-group, .settings-subsection, details.settings-fold';

  function createSettingsPageIndex(deps) {
    var scroller = deps.scroller;
    var getActiveCard = deps.getActiveCard;
    var doc = scroller && scroller.ownerDocument;
    var host = scroller && scroller.parentNode;
    if (!doc || !host) return { refresh: function () {}, dispose: function () {} };
    var win = doc.defaultView || {};
    var nav = null, entries = [], signature = '', pinned = -1, frame = 0, observer = null, observedCard = null;

    function headingOf(group) {
      return [].filter.call(group.children, function (child) {
        return child.matches('.settings-group-heading, summary');
      })[0] || null;
    }
    function labelOf(heading) {
      return [].map.call(heading.childNodes, function (node) {
        return node.nodeType === 1 && node.classList.contains('settings-fold-count') ? '' : node.textContent;
      // Joined with a space: a count beside the title ("People" + "1 of 8") is its own element, with no space in the markup.
      }).join(' ').replace(/\s+/g, ' ').trim();
    }
    function collect(card) {
      if (!card) return [];
      return [].map.call(card.querySelectorAll(PAGE_INDEX_GROUPS), function (group) {
        var outer = group.parentElement.closest(PAGE_INDEX_GROUPS);
        var heading = (outer && card.contains(outer)) || group.closest('[hidden]') ? null : headingOf(group);
        return heading ? { group: group, heading: heading, label: labelOf(heading) } : null;
      }).filter(function (entry) { return entry && entry.label; });
    }
    function offsetOf(entry) {
      return entry.group.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    }
    function syncCurrent() {
      var current = 0;
      for (var i = 0; i < entries.length; i++) if (offsetOf(entries[i]) <= 24) current = i;
      if (pinned >= 0 && pinned < entries.length) current = pinned;
      [].forEach.call(nav.querySelectorAll('[data-page-index]'), function (link, index) {
        if ((index === current) === link.hasAttribute('aria-current')) return;
        if (index === current) link.setAttribute('aria-current', 'true'); else link.removeAttribute('aria-current');
      });
    }
    function schedule() {
      if (frame) return;
      frame = typeof win.requestAnimationFrame === 'function' ? win.requestAnimationFrame(render) : setTimeout(render, 16);
    }
    function onScroll() { if (nav && !nav.hidden) syncCurrent(); }
    function releasePin() { pinned = -1; }
    function onClick(event) {
      var link = event.target.closest('[data-page-index]');
      var entry = link ? entries[Number(link.getAttribute('data-page-index'))] : null;
      if (!link) return;
      event.preventDefault();
      if (!entry) return;
      // The clicked group stays current until the person scrolls: a group near the end cannot reach the top.
      pinned = entries.indexOf(entry);
      if (entry.group.tagName === 'DETAILS') entry.group.open = true;
      var top = Math.max(0, scroller.scrollTop + offsetOf(entry) - 8);
      var calm = typeof win.matchMedia === 'function' && win.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (typeof scroller.scrollTo === 'function') scroller.scrollTo({ top: top, behavior: calm ? 'auto' : 'smooth' });
      else scroller.scrollTop = top;
      if (entry.heading.tagName !== 'SUMMARY' && !entry.heading.hasAttribute('tabindex')) entry.heading.setAttribute('tabindex', '-1');
      entry.heading.focus({ preventScroll: true });
      syncCurrent();
    }
    function observe(card) {
      if (card === observedCard || typeof win.MutationObserver !== 'function') return;
      if (observer) observer.disconnect();
      observedCard = card;
      observer = card ? new win.MutationObserver(schedule) : null;
      if (observer) observer.observe(card, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });
    }
    function render() {
      frame = 0;
      var card = getActiveCard();
      observe(card);
      entries = collect(card);
      if (entries.length < PAGE_INDEX_MIN_ENTRIES) {
        if (nav) nav.hidden = true;
        return;
      }
      if (!nav) {
        nav = doc.createElement('nav');
        nav.className = 'settings-page-index';
        nav.addEventListener('click', onClick);
        scroller.addEventListener('scroll', onScroll, { passive: true });
        ['wheel', 'touchstart', 'keydown'].forEach(function (type) { scroller.addEventListener(type, releasePin, { passive: true }); });
        host.appendChild(nav);
      }
      var jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (key, fallback) { return fallback; };
      var title = jt('settings.pageIndex.label', 'On this page');
      var nextSignature = entries.map(function (entry) { return entry.label; }).join('\n');
      if (nextSignature !== signature) {
        signature = nextSignature;
        pinned = -1;
        nav.setAttribute('aria-label', title);
        nav.innerHTML = '<span class="settings-page-index-label" aria-hidden="true">' + escapeHtml(title) + '</span>'
          + entries.map(function (entry, index) {
            return '<a class="settings-page-index-link" href="#" data-page-index="' + index + '">' + escapeHtml(entry.label) + '</a>';
          }).join('');
      }
      nav.setAttribute('data-wide', String(card.classList.contains('settings-card--wide')));
      nav.hidden = false;
      syncCurrent();
    }
    return {
      refresh: function () { pinned = -1; render(); },
      dispose: function () {
        if (observer) observer.disconnect();
        observer = null;
        observedCard = null;
        if (!nav) return;
        scroller.removeEventListener('scroll', onScroll);
        ['wheel', 'touchstart', 'keydown'].forEach(function (type) { scroller.removeEventListener(type, releasePin); });
        nav.remove();
        nav = null;
        signature = '';
      },
    };
  }

  /*
   * Registry-driven nav rendering. The left-rail markup is generated from the
   * section registry (the single source of truth for groups/order/labels) rather
   * than hand-authored in index.html, so the nav can never drift from the registry.
   * Must run BEFORE bootstrap-dom resolves the per-section nav-item ids
   * (usageSettingsNavItem, developerSettingsNavItem, …) — see renderer-bootstrap-utils.js.
   */
  function buildNavItemMarkup(section, options) {
    var isDefault = Boolean(options && options.isDefault);
    var classes = 'settings-nav-item';
    if (isDefault) { classes += ' active'; }
    var navItemId = section.navItemId || ('settingsNav-' + section.id);
    var actionBtn = (typeof globalThis !== 'undefined' && globalThis.inventoryActionButton)
      || (typeof require === 'function' ? require('../inventory/action-button') : null);
    var dataset = { 'settings-section': section.id };
    if (section.featureFlag) dataset['feature-flag'] = section.featureFlag;
    var attrs = options && options.groupLabelId ? { 'aria-describedby': options.groupLabelId } : undefined;
    return actionBtn({
      plain: true,
      className: classes,
      domId: navItemId,
      role: 'tab',
      ariaSelected: isDefault,
      ariaControls: 'settingsContentPanel',
      tabIndex: isDefault ? 0 : -1,
      hidden: Boolean(section.featureFlag),
      dataset: dataset,
      attrs: attrs,
      // Label span + fixed badge slot (empty at zero, so geometry never changes).
      trustedHtml: '<span class="settings-nav-item-label">' + escapeHtml(section.label) + '</span>'
        + '<span class="settings-nav-item-badge" data-tone=""></span>',
    });
  }

  /* Paint or clear (empty text) the count badge on one nav item; `root` is any
   * node that can querySelector the rail. Idempotent, safe on every render pass. */
  function setNavItemBadge(root, sectionId, text, tone) {
    var id = String(sectionId || '').trim();
    var item = id && root && typeof root.querySelector === 'function'
      ? root.querySelector('.settings-nav-item[data-settings-section="' + id + '"]') : null;
    var slot = item ? item.querySelector('.settings-nav-item-badge') : null;
    if (!slot) return null;
    var nextText = String(text == null ? '' : text).trim();
    var nextTone = nextText && /^(warning|pending|success|danger|count)$/.test(String(tone || '').trim()) ? String(tone).trim() : '';
    if (slot.textContent !== nextText) slot.textContent = nextText;
    if (slot.getAttribute('data-tone') !== nextTone) slot.setAttribute('data-tone', nextTone);
    // A plain count (row 202) also reads in the small-window picker, which has no badge: "Changed settings (3)".
    var option = item.ownerDocument.querySelector('#settingsNavPicker option[value="' + id + '"]');
    if (option && (nextTone === 'count' || option.hasAttribute('data-label'))) {
      if (!option.hasAttribute('data-label')) option.setAttribute('data-label', option.textContent);
      var shown = option.getAttribute('data-label') + (nextTone === 'count' ? ' (' + nextText + ')' : '');
      if (option.textContent !== shown) option.textContent = shown;
    }
    return slot;
  }

  /* A tablist may own tabs only. The group wrapper is presentational and the
   * group name is hidden as an element, then read with each tab as its
   * description, so the grouping is still announced. An unlabelled group has neither. */
  function buildSettingsNavMarkup(groups, defaultSectionId) {
    return groups.map(function (group) {
      var labelId = group.label ? 'settingsNavGroupLabel-' + group.id : '';
      var items = (group.sections || []).map(function (section) {
        return buildNavItemMarkup(section, { isDefault: section.id === defaultSectionId, groupLabelId: labelId });
      }).join('');
      return '<div class="settings-nav-group" role="presentation" data-settings-nav-group="' + escapeHtml(group.id) + '">'
        + (labelId ? '<div class="settings-nav-label" id="' + escapeHtml(labelId) + '" aria-hidden="true">' + escapeHtml(group.label) + '</div>' : '')
        + items
        + '</div>';
    }).join('');
  }

  /*
   * Renders the nav groups, section picker and the search box into
   * `.settings-nav-header`. Runs at bootstrap before `state` exists.
   */
  function renderSettingsNav(documentRef) {
    var doc = documentRef || (typeof globalThis !== 'undefined' ? globalThis.document : null);
    if (!doc || typeof doc.querySelector !== 'function') {
      return false;
    }
    var scroll = doc.querySelector('.settings-nav .settings-nav-scroll');
    if (!scroll) {
      return false;
    }
    var groups = typeof sectionRegistry.getSettingsGroups === 'function'
      ? sectionRegistry.getSettingsGroups()
      : [];
    if (!groups.length) {
      return false;
    }
    scroll.innerHTML = buildSettingsNavMarkup(groups, DEFAULT_SECTION);
    var header = doc.querySelector('.settings-nav .settings-nav-header');
    if (header) {
      var inventory = (typeof globalThis !== 'undefined' && globalThis.inventory)
        || (typeof require === 'function' ? { selectField: require('../inventory/select-field') } : null);
      var jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (key, fallback) { return fallback; };
      var existingPicker = header.querySelector('[data-settings-nav-picker]');
      existingPicker?.remove();
      header.insertAdjacentHTML('beforeend', '<div class="settings-nav-picker" data-settings-nav-picker>' + inventory.selectField({
        id: 'settingsNavPicker',
        ariaLabel: jt('settings.shell.sectionPickerLabel', 'Settings section'),
        value: DEFAULT_SECTION,
        // An unlabelled group (Readiness) lists its pages as plain options ahead of the optgroups.
        options: [].concat.apply([], groups.map(function (group) {
          var options = group.sections.map(function (section) { return { value: section.id, label: section.label }; });
          return group.label ? [{ label: group.label, options: options }] : options;
        })),
      }) + '</div>');
      syncFeatureFlaggedSettings(doc, {});
      var existingSearch = header.querySelector('[data-settings-search]');
      if (existingSearch) {
        existingSearch.parentNode.removeChild(existingSearch);
      }
      if (searchUtils && typeof searchUtils.buildSettingsSearchBoxMarkup === 'function') {
        header.insertAdjacentHTML('beforeend', searchUtils.buildSettingsSearchBoxMarkup());
      }
    }
    return true;
  }

  /* Shows the nav item, its picker option and its card for each feature-flagged
   * section whose flag is exactly true in `featureFlags`; hides them otherwise.
   * Idempotent: the Settings render pass calls it with the current flag state. */
  function syncFeatureFlaggedSettings(documentRef, featureFlags) {
    var doc = documentRef || (typeof globalThis !== 'undefined' ? globalThis.document : null);
    if (!doc || typeof doc.querySelectorAll !== 'function') return;
    var flags = featureFlags && typeof featureFlags === 'object' ? featureFlags : {};
    [].forEach.call(doc.querySelectorAll('[data-feature-flag]'), function (node) {
      var on = flags[node.getAttribute('data-feature-flag')] === true;
      if (node.hidden === on) node.hidden = !on;
      var sectionId = node.classList.contains('settings-nav-item') ? node.getAttribute('data-settings-section') : '';
      var option = sectionId ? doc.querySelector('#settingsNavPicker option[value="' + sectionId + '"]') : null;
      if (option) { option.hidden = !on; option.disabled = !on; }
    });
  }

  return {
    syncFeatureFlaggedSettings: syncFeatureFlaggedSettings,
    createSettingsNavController: createSettingsNavController,
    createSettingsPageIndex: createSettingsPageIndex,
    buildSettingsNavMarkup: buildSettingsNavMarkup,
    renderSettingsNav: renderSettingsNav,
    setNavItemBadge: setNavItemBadge,
  };
});
