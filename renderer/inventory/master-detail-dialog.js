/**
 * renderer/inventory/master-detail-dialog.js
 *
 * Two-pane dialog primitive (row 206 wave 7, C34): a list on the left, the
 * selected item on the right, an optional footer under both. Built on the
 * help overlay, which owns the scrim, the title, the close button, Escape, the
 * focus trap and focus restore, and, through its `inertTargets`, makes the page
 * behind inert. Esc, a click outside and the close button (`beforeClose('escape')`,
 * `'outside'`, `'close'`) close it unless `beforeClose` says no; `close()` never asks.
 *
 * The primitive owns the list (a roving-tabindex listbox) and the empty panes.
 * The caller owns every string and the detail and footer content: it fills
 * `detailEl()` from `onSelect(id, detailEl)` and `footerEl()` as it likes.
 * List labels, meta lines and group headings are drawn with textContent.
 *
 * Single pane: while the list has no items (from open() until the first setList
 * with items, and after any setList with none) the root carries
 * `inv-md-dialog--single`, the detail pane is hidden and emptied, and the empty
 * text spans the body. `setList({ groups, selectedId, emptyText, listNote })`:
 * a non-empty `listNote` draws one wrapped line above the listbox (not an option).
 * Footer: `footerEl()` is a flex row; callers fill it with
 * `.inv-md-dialog__footer-status` (start), `.inv-md-dialog__footer-actions` (end)
 * and `.inv-md-dialog__link` (the one accent text link).
 * Focus starts on the dialog, then moves to the selected row on the first list
 * with items (unless the user already moved it elsewhere). A changed selection
 * scrolls the detail pane to the top; select() scrolls the row into view; an
 * enabled row shows its label as a title only while the label is cut off.
 *
 * Group counts: a labelled group's heading ends in `.inv-md-dialog__count`, the number of rows shown.
 * Search: `open({ search: { label, placeholder, noneText } })` puts one search field at the top of the list
 * while it has items. A row matches on its `searchText`, else its label and meta (case-insensitive substring
 * of the trimmed query); the others, and groups with no shown row, get `hidden`, and the counts follow. The
 * selection is kept when its row is filtered out. setList() applies the query again and never re-creates the
 * field. Arrow Down in the field goes to the first shown enabled row, Arrow Up on that row comes back; Esc in
 * a field with text clears it (beforeClose is not asked), in an empty one it closes as usual. The query ends
 * with the dialog.
 * Header switcher and `instant`: `open({ switcher, instant, initialFocus: 'switcher' })` pass through to the
 * help overlay (see it); the frame never moves the selection itself, the caller opens the other dialog.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root, function () { return require('./help-overlay'); }, function () { return require('./text-field'); });
    return;
  }
  root.inventoryMasterDetailDialog = factory(root, function () { return root.inventoryHelpOverlay; }, function () { return root.inventoryTextField; });
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root, loadHelpOverlay, loadTextField) {
  'use strict';

  var OPTION_SELECTOR = '[role="option"]';

  function createMasterDetailDialog(deps) {
    var options = deps || {};
    var doc = options.document || (typeof document !== 'undefined' ? document : null);
    var overlayFactory = options.helpOverlayFactory
      || (root && root.inventoryHelpOverlay && root.inventoryHelpOverlay.createHelpOverlay)
      || (loadHelpOverlay() || {}).createHelpOverlay;
    if (typeof overlayFactory !== 'function') {
      throw new Error('inventoryMasterDetailDialog: renderer/inventory/help-overlay.js must load before this module');
    }
    var overlay = overlayFactory({
      document: doc,
      hostId: options.hostId || 'inv-md-dialog',
      overlayManager: options.overlayManager,
    });

    var listWrapEl = null;
    var listboxEl = null;
    var emptyEl = null;
    var detailPaneEl = null;
    var footerPaneEl = null;
    var dialogEl = null;
    var rootEl = null;
    var noteEl = null;
    var searchEl = null;
    var searchInput = null;
    var noneEl = null;
    var groupRefs = [];
    var conf = null;
    var items = [];
    var selected = null;
    var listed = false;
    var focusPending = false;

    function reset() {
      if (listboxEl) {
        listboxEl.removeEventListener('click', handleClick);
        listboxEl.removeEventListener('keydown', handleKeydown);
      }
      if (searchEl) {
        searchEl.removeEventListener('input', handleSearchInput);
        searchEl.removeEventListener('keydown', handleSearchKeydown);
      }
      listWrapEl = listboxEl = emptyEl = detailPaneEl = footerPaneEl = dialogEl = rootEl = noteEl = null;
      searchEl = searchInput = noneEl = null;
      groupRefs = [];
      conf = null;
      items = [];
      selected = null;
      listed = false;
      focusPending = false;
    }

    function optionEls() {
      return listboxEl ? Array.prototype.slice.call(listboxEl.querySelectorAll(OPTION_SELECTOR)) : [];
    }

    // Rows a key can reach: enabled and not filtered out.
    function enabledEls() {
      return optionEls().filter(function (el) { return el.getAttribute('aria-disabled') !== 'true' && !el.hidden; });
    }

    function findItem(id) {
      for (var i = 0; i < items.length; i += 1) {
        if (items[i].id === id) return items[i];
      }
      return null;
    }

    function isEnabled(id) {
      var item = id == null ? null : findItem(String(id));
      return !!item && !item.disabled;
    }

    // The tab stop is the selected row; with that row filtered out the first shown enabled row takes it.
    function paintSelection() {
      var all = optionEls();
      var reachable = enabledEls();
      var stop = reachable.filter(function (el) { return el.getAttribute('data-md-id') === selected; })[0] || reachable[0];
      all.forEach(function (el) {
        el.setAttribute('aria-selected', el.getAttribute('data-md-id') === selected ? 'true' : 'false');
        if (el.getAttribute('aria-disabled') !== 'true') el.setAttribute('tabindex', el === stop ? '0' : '-1');
      });
    }

    function selectedEl() {
      var found = optionEls().filter(function (el) { return el.getAttribute('data-md-id') === selected; });
      return found[0] || null;
    }

    function notify() {
      if (detailPaneEl && selected !== null) detailPaneEl.scrollTop = 0;
      if (conf && typeof conf.onSelect === 'function' && selected !== null) {
        try { conf.onSelect(selected, detailPaneEl); } catch (_e) { /* the caller's fill failed; the dialog stays usable */ }
      }
    }

    function choose(id) {
      selected = id;
      paintSelection();
      notify();
    }

    function select(id) {
      if (!listboxEl || !isEnabled(id)) return false;
      if (String(id) !== selected) choose(String(id));
      var row = selectedEl();
      if (row && typeof row.scrollIntoView === 'function') {
        try { row.scrollIntoView({ block: 'nearest' }); } catch (_e) { /* ignore */ }
      }
      return true;
    }

    function move(target) {
      if (!target) return;
      select(target.getAttribute('data-md-id'));
      try { target.focus(); } catch (_e) { /* ignore */ }
    }

    function optionOf(event) {
      var node = event.target;
      return node && typeof node.closest === 'function' ? node.closest(OPTION_SELECTOR) : null;
    }

    function handleClick(event) {
      var el = optionOf(event);
      if (el && el.getAttribute('aria-disabled') !== 'true') move(el);
    }

    function handleKeydown(event) {
      var key = String(event.key || '');
      var enabled = enabledEls();
      if (!enabled.length) return;
      var current = optionOf(event) || selectedEl();
      var index = enabled.indexOf(current);
      var target;
      if (key === 'ArrowDown') target = enabled[Math.min(index + 1, enabled.length - 1)];
      else if (key === 'ArrowUp') {
        if (index === 0 && searchEl && searchEl.parentNode) {
          event.preventDefault();
          searchInput.focus();
          return;
        }
        target = enabled[Math.max(index - 1, 0)];
      }
      else if (key === 'Home') target = enabled[0];
      else if (key === 'End') target = enabled[enabled.length - 1];
      else if ((key === 'Enter' || key === ' ') && index !== -1) target = current;
      else return;
      event.preventDefault();
      move(target);
    }

    function normalize(groups) {
      var out = [];
      (Array.isArray(groups) ? groups : []).forEach(function (group) {
        var list = (group && Array.isArray(group.items) ? group.items : []).filter(function (item) {
          return item && item.id !== undefined && item.id !== null && String(item.id) !== '';
        }).map(function (item) {
          var label = String(item.label == null ? item.id : item.label);
          var meta = item.meta == null ? '' : String(item.meta);
          return {
            id: String(item.id),
            label: label,
            meta: meta,
            search: (typeof item.searchText === 'string' ? item.searchText : label + ' ' + meta).toLowerCase(),
            disabled: item.disabled === true,
            title: item.title == null ? '' : String(item.title),
            // A caller's extra class for the row (a muted row that is still selectable); tokens only.
            className: typeof item.className === 'string' ? item.className.split(/\s+/).filter(function (token) { return /^[A-Za-z0-9_-]+$/.test(token); }).join(' ') : '',
          };
        });
        if (list.length) out.push({ label: group.label == null ? '' : String(group.label), items: list });
      });
      return out;
    }

    function textEl(tag, className, text) {
      var el = doc.createElement(tag);
      el.className = className;
      el.textContent = text;
      return el;
    }

    function optionNode(item) {
      var el = doc.createElement('div');
      el.className = 'inv-md-dialog__option' + (item.className ? ' ' + item.className : '');
      el.setAttribute('role', 'option');
      el.setAttribute('data-md-id', item.id);
      el.setAttribute('aria-selected', 'false');
      if (item.disabled) {
        el.setAttribute('aria-disabled', 'true');
        if (item.title) el.setAttribute('title', item.title);
      } else {
        el.setAttribute('tabindex', '-1');
      }
      var labelEl = textEl('span', 'inv-md-dialog__option-label', item.label);
      el.appendChild(labelEl);
      // An enabled row names itself in a title only while its label is cut off.
      if (!item.disabled) {
        el.addEventListener('pointerenter', function () {
          if (labelEl.scrollWidth > labelEl.clientWidth) el.setAttribute('title', item.label);
          else el.removeAttribute('title');
        });
      }
      if (item.meta) el.appendChild(textEl('span', 'inv-md-dialog__option-meta', item.meta));
      return el;
    }

    function renderList(groups) {
      listboxEl.textContent = '';
      groupRefs = [];
      groups.forEach(function (group) {
        var wrap = doc.createElement('div');
        wrap.className = 'inv-md-dialog__group';
        var ref = { wrap: wrap, countEl: null, rows: [] };
        if (group.label) {
          wrap.setAttribute('role', 'group');
          wrap.setAttribute('aria-label', group.label);
          var heading = textEl('div', 'inv-md-dialog__group-heading', group.label);
          heading.setAttribute('aria-hidden', 'true');
          ref.countEl = textEl('span', 'inv-md-dialog__count', String(group.items.length));
          ref.countEl.setAttribute('aria-hidden', 'true');
          heading.appendChild(ref.countEl);
          wrap.appendChild(heading);
        } else {
          wrap.setAttribute('role', 'presentation');
        }
        group.items.forEach(function (item) {
          var el = optionNode(item);
          ref.rows.push({ el: el, text: item.search });
          wrap.appendChild(el);
        });
        groupRefs.push(ref);
        listboxEl.appendChild(wrap);
      });
    }

    // Hides the rows and groups the query does not match and brings the counts and the none note along.
    function applyFilter() {
      if (!listboxEl) return;
      var query = searchInput ? searchInput.value.trim().toLowerCase() : '';
      var total = 0;
      groupRefs.forEach(function (ref) {
        var count = 0;
        ref.rows.forEach(function (row) {
          row.el.hidden = !!query && row.text.indexOf(query) === -1;
          if (!row.el.hidden) count += 1;
        });
        ref.wrap.hidden = count === 0;
        if (ref.countEl) ref.countEl.textContent = String(count);
        total += count;
      });
      if (noneEl) noneEl.hidden = !(query && items.length && total === 0);
    }

    function refilter() {
      applyFilter();
      paintSelection();
    }

    function handleSearchInput() {
      refilter();
    }

    function handleSearchKeydown(event) {
      if (String(event.key || '') !== 'ArrowDown') return;
      var first = enabledEls()[0];
      if (!first) return;
      event.preventDefault();
      move(first);
    }

    function buildSearch(spec) {
      var textField = (options.textField || (root && root.inventoryTextField) || (loadTextField && loadTextField()));
      if (typeof textField !== 'function') return;
      searchEl = doc.createElement('div');
      searchEl.className = 'inv-md-dialog__search';
      searchEl.innerHTML = textField({ ariaLabel: spec.label, placeholder: spec.placeholder });
      searchInput = searchEl.querySelector('input');
      if (!searchInput) {
        searchEl = null;
        return;
      }
      searchInput.setAttribute('type', 'search');
      searchInput.setAttribute('autocomplete', 'off');
      searchEl.addEventListener('input', handleSearchInput);
      searchEl.addEventListener('keydown', handleSearchKeydown);
      noneEl = textEl('p', 'inv-md-dialog__list-note', spec.noneText);
      noneEl.classList.add('inv-md-dialog__search-none');
      noneEl.setAttribute('role', 'status');
      noneEl.hidden = true;
      listWrapEl.appendChild(noneEl);
    }

    // The caller's beforeClose is not asked when Esc only clears the field.
    function beforeClose(reason) {
      if (reason === 'escape' && searchInput && searchInput.value && doc.activeElement === searchInput) {
        searchInput.value = '';
        refilter();
        return false;
      }
      return conf && typeof conf.beforeClose === 'function' ? conf.beforeClose(reason) : undefined;
    }

    function setList(spec) {
      if (!listboxEl) return;
      var next = spec || {};
      var groups = normalize(next.groups);
      items = [];
      groups.forEach(function (group) { items = items.concat(group.items); });
      var hadFocus = !!doc.activeElement && listboxEl.contains(doc.activeElement);
      var previous = selected;
      var firstEnabled = items.filter(function (item) { return !item.disabled; })[0];
      var chosen = null;
      if (isEnabled(next.selectedId)) chosen = String(next.selectedId);
      else if (isEnabled(previous)) chosen = previous;
      else if (firstEnabled) chosen = firstEnabled.id;

      renderList(groups);
      if (searchEl) {
        if (items.length && !searchEl.parentNode) listWrapEl.insertBefore(searchEl, listWrapEl.firstChild);
        else if (!items.length && searchEl.parentNode) searchEl.parentNode.removeChild(searchEl);
      }
      applyFilter();
      // A fallback choice (the old row is gone) must be a row the search still shows.
      if (chosen !== null && chosen !== String(next.selectedId) && chosen !== previous && enabledEls().length) chosen = enabledEls()[0].getAttribute('data-md-id');
      listboxEl.hidden = !items.length;
      var single = !items.length;
      rootEl.classList.toggle('inv-md-dialog--single', single);
      detailPaneEl.hidden = single;
      if (single) detailPaneEl.textContent = '';
      if (noteEl.parentNode) noteEl.parentNode.removeChild(noteEl);
      if (typeof next.listNote === 'string' && next.listNote) {
        noteEl.textContent = next.listNote;
        listWrapEl.insertBefore(noteEl, listboxEl);
      }
      if (emptyEl.parentNode) emptyEl.parentNode.removeChild(emptyEl);
      if (!items.length) {
        emptyEl.textContent = typeof next.emptyText === 'string' ? next.emptyText : '';
        if (emptyEl.textContent) listWrapEl.appendChild(emptyEl);
      }
      selected = chosen;
      paintSelection();
      if (chosen === null) detailPaneEl.textContent = '';

      var changed = chosen !== previous || !listed;
      listed = true;
      var chosenEl = selectedEl();
      var focusEl = chosenEl && !chosenEl.hidden ? chosenEl : (hadFocus ? enabledEls()[0] : null);
      if (focusEl && (hadFocus || (focusPending && doc.activeElement === dialogEl))) {
        try { focusEl.focus(); } catch (_e) { /* ignore */ }
      }
      if (chosenEl) focusPending = false;
      if (changed) notify();
    }

    function onRender(dialog) {
      dialogEl = dialog;
      rootEl = dialog.querySelector('.inv-md-dialog');
      listWrapEl = dialog.querySelector('.inv-md-dialog__list');
      detailPaneEl = dialog.querySelector('.inv-md-dialog__detail');
      footerPaneEl = dialog.querySelector('.inv-md-dialog__footer');
      rootEl.classList.add('inv-md-dialog--single');
      detailPaneEl.hidden = true;
      noteEl = doc.createElement('p');
      noteEl.className = 'inv-md-dialog__list-note';
      listboxEl = doc.createElement('div');
      listboxEl.className = 'inv-md-dialog__listbox';
      listboxEl.setAttribute('role', 'listbox');
      listboxEl.setAttribute('aria-label', conf.listLabel);
      listboxEl.hidden = true;
      listboxEl.addEventListener('click', handleClick);
      listboxEl.addEventListener('keydown', handleKeydown);
      listWrapEl.appendChild(listboxEl);
      if (conf.search) buildSearch(conf.search);
      emptyEl = doc.createElement('p');
      emptyEl.className = 'inv-md-dialog__empty';
      focusPending = true;
    }

    function handleClosed() {
      var onClose = conf && conf.onClose;
      reset();
      if (typeof onClose === 'function') {
        try { onClose(); } catch (_e) { /* swallow */ }
      }
    }

    function open(config) {
      if (!doc || !doc.body) return false;
      if (overlay.isOpen()) overlay.close();
      var c = config || {};
      conf = {
        listLabel: String(c.listLabel || ''),
        onSelect: c.onSelect,
        onClose: c.onClose,
        beforeClose: c.beforeClose,
        search: c.search && typeof c.search === 'object' ? {
          label: String(c.search.label || ''),
          placeholder: String(c.search.placeholder || ''),
          noneText: String(c.search.noneText || ''),
        } : null,
      };
      var wantsSwitcher = !!c.switcher && c.initialFocus === 'switcher';
      overlay.open({
        title: c.title,
        subtitle: c.subtitle,
        closeLabel: c.closeLabel,
        size: 'wide',
        initialFocus: wantsSwitcher ? 'switcher' : 'dialog',
        switcher: c.switcher,
        instant: c.instant === true,
        bodyHtml: '<div class="inv-md-dialog">'
          + '<div class="inv-md-dialog__list"></div>'
          + '<div class="inv-md-dialog__detail" tabindex="-1"></div>'
          + '<div class="inv-md-dialog__footer"></div>'
          + '</div>',
        inertTargets: c.inertTargets !== undefined ? c.inertTargets : function () {
          return [doc.getElementById('appShell')].filter(Boolean);
        },
        fallbackFocusTo: c.fallbackFocusTo,
        beforeClose: beforeClose,
        onRender: onRender,
        onClose: handleClosed,
      });
      // A switcher the shell could not draw leaves focus where it always starts.
      if (wantsSwitcher && dialogEl && !dialogEl.querySelector('.inv-help-overlay-switcher')) dialogEl.focus();
      return overlay.isOpen();
    }

    return {
      open: open,
      setList: setList,
      select: select,
      selectedId: function () { return selected; },
      detailEl: function () { return detailPaneEl; },
      footerEl: function () { return footerPaneEl; },
      isOpen: function () { return overlay.isOpen(); },
      close: function () { overlay.close(); },
      destroy: function () { overlay.destroy(); },
    };
  }

  return { createMasterDetailDialog: createMasterDetailDialog };
});
