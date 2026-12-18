/* Team sidebar context menus (row 259, C8): delegated right-click and Shift+F10/ContextMenu
 * handlers on `nav.team-panel` for Team Switcher (`#teamTabSwitch`), GPU rows, People rows, and Section headers. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) { module.exports = factory(); return; }
  root.rendererTeamSidebarMenus = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const isMenuKey = (event) => event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey);
  const SECTION_ADD = Object.freeze({
    channels: { action: 'channel-new', label: () => jt('team.channels.new', 'New channel') },
    directs: { action: 'dm-new', label: () => jt('team.dm.heading', 'New message') },
    projects: { action: 'project-new', label: () => jt('team.projects.new', 'New project') },
  });
  const menuApi = () => (globalThis.inventory && globalThis.inventory.contextMenu) || globalThis.inventoryContextMenu || null;

  async function writeClipboard(doc, text) {
    const val = String(text || '').trim();
    if (!val) return false;
    const win = (doc && doc.defaultView) || (typeof window !== 'undefined' ? window : null);
    const clip = win && win.jennyShell && win.jennyShell.clipboard;
    try {
      if (clip && typeof clip.writeText === 'function') { await clip.writeText(val); return true; }
      if (win && win.navigator && win.navigator.clipboard && typeof win.navigator.clipboard.writeText === 'function') { await win.navigator.clipboard.writeText(val); return true; }
    } catch (_e) { return false; }
    return false;
  }

  function cleanText(el) {
    const node = el && typeof el.querySelector === 'function' ? el.querySelector('.team-row__name') : null;
    return String((node || el || {}).textContent || '').replace(/[\u2066-\u2069]/g, '').trim();
  }

  function mount(rootEl, deps = {}) {
    if (!rootEl || typeof rootEl.addEventListener !== 'function') return () => {};
    let openKey = '';
    const docOf = () => rootEl.ownerDocument || (typeof document !== 'undefined' ? document : null);
    const copy = (text) => { void writeClipboard(docOf(), text); };

    function showMenu({ key, el, where, heading, ariaLabel, items, refind }) {
      const api = menuApi();
      if (!api || typeof api.show !== 'function' || !items.length) return false;
      openKey = key;
      api.show({
        ...where, rootEl: el, restoreFocusTo: el, className: 'team-sidebar-menu', heading, ariaLabel, items,
        onHide: () => {
          if (openKey === key) openKey = '';
          const doc = docOf();
          const again = !el.isConnected && typeof refind === 'function' ? refind() : null;
          if (again && doc && doc.activeElement === doc.body && typeof again.focus === 'function') again.focus({ preventScroll: true });
        },
      });
      return true;
    }

    function openGpu(el, where) {
      const vm = typeof deps.viewModel === 'function' ? deps.viewModel() : null;
      const nodeId = (el.dataset && el.dataset.teamGpu) || '';
      const row = vm && vm.gpus && Array.isArray(vm.gpus.rows) ? vm.gpus.rows.find((r) => r.node_id === nodeId) : null;
      const pcName = (row && row.name) || cleanText(el);
      const models = row && Array.isArray(row.models) ? row.models.filter(Boolean) : [];
      const items = [];
      if (models.length > 1) {
        items.push({ value: 'copy-model', label: jt('team.gpus.menu.copyModel', 'Copy model name'),
          items: models.map((m, i) => ({ value: 'copy-model-' + i, label: m, action: () => copy(m) })) });
      } else if (models.length === 1) {
        items.push({ value: 'copy-model', label: jt('team.gpus.menu.copyModel', 'Copy model name'), action: () => copy(models[0]) });
      } else {
        items.push({ value: 'copy-model', label: jt('team.gpus.menu.copyModel', 'Copy model name'), disabled: true, description: jt('team.gpus.menu.noModels', 'No models offered.') });
      }
      items.push({ value: 'copy-pc', label: jt('team.gpus.menu.copyPc', 'Copy PC name'), action: () => copy(pcName) });
      if (row && row.mine && typeof deps.openShareSettings === 'function') {
        items.push({ separator: true }, { value: 'share-settings', label: jt('team.gpus.settings', 'Sharing settings'), action: () => deps.openShareSettings() });
      }
      return showMenu({ key: 'gpu:' + nodeId, el, where, heading: pcName, ariaLabel: jt('team.gpus.menu.label', 'GPU options'), items,
        refind: () => [...rootEl.querySelectorAll('[data-team-tab-action="gpu"]')].find((n) => n.dataset.teamGpu === nodeId) || null });
    }

    function openPerson(el, where) {
      const vm = typeof deps.viewModel === 'function' ? deps.viewModel() : null;
      const team = (vm && vm.team) || (typeof deps.selectedTeam === 'function' ? deps.selectedTeam() : null);
      if (!team) return false;
      const memberId = (el.dataset && el.dataset.memberId) || '';
      const people = (vm && (vm.presence || vm.people)) || [];
      const member = memberId ? people.find((m) => m.member_id === memberId) : people.find((m) => m.member_id === team.member_id);
      const name = (member && member.display_name) || (!memberId && team.display_name) || cleanText(el);
      const isOther = Boolean(memberId && memberId !== team.member_id);
      const items = [];
      if (isOther && typeof deps.messagePerson === 'function') {
        const blocked = Boolean(el.disabled || (vm && !vm.mayStart && !(typeof deps.hasDirect === 'function' && deps.hasDirect(vm, memberId))));
        items.push({ value: 'message', label: jt('team.people.message', 'Message {name}', { name }),
          ...(blocked ? { disabled: true, description: jt('team.people.messageBlocked', 'Read-only members cannot start a direct message.') } : {}),
          action: () => { void deps.messagePerson(team.team_id, memberId); } });
      }
      items.push({ value: 'copy-name', label: jt('team.people.copyName', 'Copy name'), action: () => copy(name) });
      return showMenu({ key: 'person:' + (memberId || team.member_id || 'self'), el, where, heading: name, ariaLabel: jt('team.people.menu.label', 'Member options'), items,
        refind: () => (memberId ? [...rootEl.querySelectorAll('[data-team-tab-action="person-message"]')].find((n) => n.dataset.memberId === memberId) || null : null) });
    }

    function openSection(foldBtn, where) {
      const section = (foldBtn.dataset && foldBtn.dataset.section) || '';
      if (!section) return false;
      const folded = foldBtn.getAttribute('aria-expanded') === 'false';
      const titleNode = foldBtn.querySelector('span:not(.inv-disclosure-chevron)');
      const heading = titleNode ? titleNode.textContent.trim() : section;
      const items = [{ value: folded ? 'expand-section' : 'collapse-section',
        label: folded ? jt('team.list.menu.expand', 'Expand section') : jt('team.list.menu.collapse', 'Collapse section'),
        action: () => { if (typeof deps.toggleSection === 'function') deps.toggleSection(section); } }];
      const addSpec = SECTION_ADD[section];
      const header = foldBtn.closest('[data-team-section]');
      const addBtn = addSpec && header ? header.querySelector('[data-team-tab-action="' + addSpec.action + '"]') : null;
      if (addSpec && addBtn) {
        items.push({ separator: true }, { value: addSpec.action, label: addSpec.label(),
          ...(addBtn.disabled ? { disabled: true, description: addBtn.getAttribute('title') || '' } : {}),
          action: () => { if (!addBtn.disabled) addBtn.click(); } });
      }
      return showMenu({ key: 'section:' + section, el: foldBtn, where, heading, ariaLabel: jt('team.list.menu.label', 'Section options'), items,
        refind: () => rootEl.querySelector('[data-team-tab-action="section-fold"][data-section="' + section + '"]') });
    }

    function resolveTarget(target) {
      if (!target || typeof target.closest !== 'function' || !rootEl.contains(target) || target.closest('input, textarea, select')) return null;
      const panel = target.closest('nav.team-panel');
      if (!panel || !rootEl.contains(panel)) return null;
      const sw = target.closest('#teamTabSwitch');
      if (sw) return { kind: 'switch', key: 'switch', el: sw };
      const gpu = target.closest('[data-team-tab-action="gpu"]');
      if (gpu) return { kind: 'gpu', key: 'gpu:' + (gpu.dataset.teamGpu || ''), el: gpu };
      const personBtn = target.closest('[data-team-tab-action="person-message"]');
      if (personBtn) return { kind: 'person', key: 'person:' + (personBtn.dataset.memberId || ''), el: personBtn };
      const peopleLi = target.closest('[data-team-people-list] > li');
      if (peopleLi) {
        const inner = peopleLi.querySelector('[data-team-tab-action="person-message"]') || (peopleLi.classList.contains('team-row--member') ? peopleLi : peopleLi.querySelector('.team-row--member'));
        if (inner) return { kind: 'person', key: 'person:' + ((inner.dataset && inner.dataset.memberId) || 'self'), el: inner };
      }
      const memberRow = target.closest('.team-row--member');
      if (memberRow) return { kind: 'person', key: 'person:' + ((memberRow.dataset && memberRow.dataset.memberId) || 'self'), el: memberRow };
      const fold = target.closest('[data-team-tab-action="section-fold"]') || (target.closest('[data-team-section]') && target.closest('[data-team-section]').querySelector('[data-team-tab-action="section-fold"]'));
      return fold ? { kind: 'section', key: 'section:' + (fold.dataset.section || ''), el: fold } : null;
    }

    function dispatch(hit, where) {
      if (!hit) return false;
      if (hit.kind === 'switch') return typeof deps.openSwitchMenu === 'function' ? (deps.openSwitchMenu(), true) : false;
      if (hit.kind === 'gpu') return openGpu(hit.el, where);
      if (hit.kind === 'person') return openPerson(hit.el, where);
      return hit.kind === 'section' ? openSection(hit.el, where) : false;
    }

    function onContextMenu(event) {
      if (!event || event.defaultPrevented) return;
      const hit = resolveTarget(event.target);
      if (!hit) return;
      if (event.button !== 2 && openKey === hit.key) { event.preventDefault(); return; }
      if (dispatch(hit, { anchorX: event.clientX, anchorY: event.clientY })) event.preventDefault();
    }

    function onKeydown(event) {
      if (!event || event.defaultPrevented || !isMenuKey(event)) return;
      const hit = resolveTarget(event.target);
      if (hit && dispatch(hit, { anchorEl: hit.el })) event.preventDefault();
    }

    rootEl.addEventListener('contextmenu', onContextMenu);
    rootEl.addEventListener('keydown', onKeydown);
    return function dispose() {
      rootEl.removeEventListener('contextmenu', onContextMenu);
      rootEl.removeEventListener('keydown', onKeydown);
      if (openKey) { openKey = ''; const api = menuApi(); if (api && typeof api.hide === 'function') api.hide({ restoreFocus: false }); }
    };
  }

  return { mount };
});
