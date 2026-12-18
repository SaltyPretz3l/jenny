/* renderer/chat/renderer-chat-right-rail.js - the Chat room's permanent right icon rail (UMD).
 *
 * Row 204 (the chat right rail session hub plan, section 3.3). A 38px column at the far end of
 * #chatWorkbench, beside the drawer (renderer-chat-right-drawer.js): the chat group (Session, Artifacts, Changes,
 * Project), a hairline, the tools (Runs, Terminal, Live), a second hairline only while a contextual icon shows
 * (Browser, File, Activity), a spacer, and Customize at the bottom.
 *
 *   - Each icon is an inventory action button with data-rail-view, aria-pressed (the drawer shows it), a title, and
 *     an accessible name that carries its badge ("Changes, 2 waiting").
 *   - Badges are quiet: a small count ("99+" past 99) or a toned dot, optionally pulsing (never under reduced motion).
 *   - One tab stop: ArrowUp, ArrowDown, Home and End move across the icons and Customize; Enter and Space activate.
 * It owns no state: deps.getItems() says what to show, and the binding re-renders it after every change.
 * The room's icons and view names (ICONS, viewLabels) live here too: the rail, the drawer and the binding share them. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererChatRightRail = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const SVG_OPEN = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">';
  const ICONS = Object.freeze({
    chats: `${SVG_OPEN}<path d="M3 3.5h10a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H8.5L5.5 14v-2.5H3a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1z"/></svg>`,
    newChat: `${SVG_OPEN}<path d="M8 3.5v9M3.5 8h9"/></svg>`,
    session: `${SVG_OPEN}<rect x="2.5" y="2.5" width="11" height="11" rx="1.5"/><path d="M10 2.5v11"/></svg>`,
    artifacts: `${SVG_OPEN}<path d="M4 2.5h5.5L12 5v8.5H4z"/><path d="M9.5 2.5V5H12"/></svg>`,
    changes: `${SVG_OPEN}<path d="M4 2.5v11M12 2.5v11M2.5 5.5H5.5M10.5 10.5h3M12 9v3"/></svg>`,
    preview: `${SVG_OPEN}<path d="M1.5 8s2.5-4.5 6.5-4.5S14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/></svg>`,
    browser: `${SVG_OPEN}<circle cx="8" cy="8" r="5.5"/><path d="M2.5 8h11M8 2.5c2 2 2 9 0 11M8 2.5c-2 2-2 9 0 11"/></svg>`,
    'live-view': `${SVG_OPEN}<path d="M5 3.5v9l7-4.5z"/></svg>`,
    terminal: `${SVG_OPEN}<rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M4.5 6.5L6.5 8l-2 1.5M8 10h3"/></svg>`,
    activity: `${SVG_OPEN}<path d="M2 8.5h3l1.5-4 3 7 1.5-3H14"/></svg>`,
    project: `${SVG_OPEN}<path d="M2 4.5h4l1.5 1.5H14v6.5H2z"/></svg>`,
    runs: `${SVG_OPEN}<circle cx="8" cy="8" r="5.5"/><path d="M8 5v3l2 1.5"/></svg>`,
    helpers: `${SVG_OPEN}<circle cx="5.5" cy="5.5" r="2"/><circle cx="11.5" cy="6.5" r="1.8"/><path d="M2 13.5v-1.2a3.5 3.5 0 0 1 7 0v1.2M9.5 13.5v-1a2.7 2.7 0 0 1 4.5-2"/></svg>`,
    close: `${SVG_OPEN}<path d="M4 4l8 8M12 4l-8 8"/></svg>`,
    customize: `${SVG_OPEN}<path d="M3 4.5h10M3 8h10M3 11.5h10"/><circle cx="6" cy="4.5" r="1.3"/><circle cx="10.5" cy="8" r="1.3"/><circle cx="5" cy="11.5" r="1.3"/></svg>`,
    wide: `${SVG_OPEN}<path d="M5.5 5L2.5 8l3 3M10.5 5l3 3-3 3M2.5 8h11"/></svg>`,
    back: `${SVG_OPEN}<path d="M9.5 3.5L5 8l4.5 4.5"/></svg>`,
    maximize: `${SVG_OPEN}<path d="M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5L9 7M2.5 13.5L7 9"/></svg>`,
    restore: `${SVG_OPEN}<path d="M13 7H9V3M3 9h4v4M9 7l4.5-4.5M7 9l-4.5 4.5"/></svg>`,
  });

  // The views' names. They resolve at render time, so a language switch shows at the next render.
  function viewLabels(jt) {
    return {
      chats: () => jt('chat.workbench.view.chats', 'Chats'),
      session: () => jt('chat.workbench.view.session', 'Session'),
      artifacts: () => jt('chat.workbench.view.artifacts', 'Artifacts'),
      changes: () => jt('chat.workbench.view.changes', 'Changes'),
      project: () => jt('chat.workbench.view.project', 'Project'),
      preview: () => jt('chat.workbench.view.preview', 'File'),
      browser: () => jt('chat.workbench.view.browser', 'Browser'),
      'live-view': () => jt('chat.workbench.view.liveView', 'Live'),
      terminal: () => jt('chat.workbench.view.terminal', 'Terminal'),
      runs: () => jt('chat.workbench.view.runs', 'Runs'),
      helpers: () => jt('chat.workbench.view.helpers', 'Helpers'),
      activity: () => jt('chat.workbench.view.activity', 'Activity'),
    };
  }

  const TONES = Object.freeze(['accent', 'warn', 'danger']);
  const STOP_SELECTOR = '[data-rail-view],[data-rail-action]';

  function countText(count) {
    return count > 99 ? '99+' : String(count);
  }

  // A badge as the rail shows it: { count } over 0, or { dot: { tone, pulse } }, else null.
  function normalizeBadge(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const count = Math.max(0, Math.floor(Number(raw.count) || 0));
    const dot = raw.dot && typeof raw.dot === 'object' ? raw.dot : null;
    const label = typeof raw.label === 'string' ? raw.label : '';
    if (count > 0) return { count, label, pulse: Boolean(dot && dot.pulse === true) };
    if (dot) return { dot: { tone: TONES.indexOf(dot.tone) >= 0 ? dot.tone : 'accent', pulse: dot.pulse === true }, label };
    return null;
  }

  /* deps = { doc, jt, actionButton, contextMenu, icons, getItems() -> [{ id, label, group, pressed, badge }],
   *   customizeItems() -> context menu items, onActivate(id, buttonEl) } */
  function createChatRightRail(deps) {
    const d = deps;
    const doc = d.doc;
    const jt = typeof d.jt === 'function' ? d.jt : (k, def) => def;
    const icons = d.icons || {};
    const nav = doc.createElement('nav');
    nav.className = 'chat-right-rail';
    nav.id = 'chatRightRail';
    let key = '';
    let stop = ''; // the one tab stop: 'view:<id>' or 'customize'

    function badgeName(item, badge) {
      if (!badge) return item.label;
      const text = badge.label || (badge.count
        ? jt('chat.rightRail.waiting', '{count} waiting', { count: badge.count })
        : jt('chat.rightRail.somethingNew', 'something new'));
      return jt('chat.rightRail.nameWithBadge', '{name}, {badge}', { name: item.label, badge: text });
    }

    function badgeMarkup(badge) {
      if (!badge) return '';
      if (badge.count) {
        return '<span class="chat-right-rail-badge" aria-hidden="true"' + (badge.pulse ? ' data-pulse="true"' : '') + '>' + countText(badge.count) + '</span>';
      }
      return '<span class="chat-right-rail-dot" aria-hidden="true" data-tone="' + badge.dot.tone + '"' + (badge.dot.pulse ? ' data-pulse="true"' : '') + '></span>';
    }

    function iconButton(stopKey, opts) {
      return d.actionButton(Object.assign({ plain: true, tabIndex: stopKey === stop ? 0 : -1 }, opts));
    }

    function markup(items) {
      const out = [];
      const groups = [items.filter((i) => i.group === 'chat'), items.filter((i) => i.group === 'tools'), items.filter((i) => i.group === 'contextual')];
      groups.forEach((list, index) => {
        if (!list.length) return;
        if (index > 0 && out.length) out.push('<span class="chat-right-rail-divider" aria-hidden="true"></span>');
        list.forEach((item) => {
          const badge = normalizeBadge(item.badge);
          out.push(iconButton('view:' + item.id, {
            id: 'rail-' + item.id,
            className: 'chat-right-rail-button',
            ariaLabel: badgeName(item, badge),
            title: item.label,
            ariaPressed: item.pressed === true,
            dataset: { 'rail-view': item.id },
            trustedHtml: (icons[item.id] || '') + badgeMarkup(badge),
          }));
        });
      });
      out.push('<span class="chat-right-rail-spacer" aria-hidden="true"></span>');
      const customize = jt('chat.rightRail.customize', 'Customize panels');
      out.push(iconButton('customize', {
        id: 'rail-customize', className: 'chat-right-rail-button chat-right-rail-customize', ariaLabel: customize, title: customize,
        ariaHaspopup: 'menu', dataset: { 'rail-action': 'customize' }, trustedHtml: icons.customize || '',
      }));
      return out.join('');
    }

    const stopOf = (node) => (node.hasAttribute('data-rail-view') ? 'view:' + node.getAttribute('data-rail-view') : 'customize');
    const stops = () => Array.from(nav.querySelectorAll(STOP_SELECTOR));

    function render() {
      const items = (typeof d.getItems === 'function' ? d.getItems() : []) || [];
      const ids = items.map((i) => 'view:' + i.id);
      // The tab stop stays where it was; a stop that left falls to the pressed icon, then the first.
      if (stop !== 'customize' && ids.indexOf(stop) < 0) {
        const pressed = items.find((i) => i.pressed === true);
        stop = pressed ? 'view:' + pressed.id : (ids[0] || 'customize');
      }
      nav.setAttribute('aria-label', jt('chat.rightRail.label', 'Chat panels'));
      const html = markup(items);
      if (html === key) return;
      const focused = doc.activeElement && nav.contains(doc.activeElement) ? stopOf(doc.activeElement) : '';
      key = html;
      nav.innerHTML = html; // inventory buttons with trusted static icons
      if (focused) focusStop(focused);
    }

    function focusStop(target) {
      const all = stops();
      const hit = all.find((node) => stopOf(node) === target) || all[0];
      if (!hit) return false;
      stop = stopOf(hit);
      all.forEach((node) => node.setAttribute('tabindex', node === hit ? '0' : '-1'));
      hit.focus({ preventScroll: true });
      return true;
    }

    function onKeyDown(event) {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const all = stops();
      const at = all.indexOf(event.target && event.target.closest ? event.target.closest(STOP_SELECTOR) : null);
      if (at < 0) return;
      let to = -1;
      if (event.key === 'ArrowDown') to = (at + 1) % all.length;
      else if (event.key === 'ArrowUp') to = (at - 1 + all.length) % all.length;
      else if (event.key === 'Home') to = 0;
      else if (event.key === 'End') to = all.length - 1;
      if (to < 0) return;
      event.preventDefault();
      focusStop(stopOf(all[to]));
    }

    function openCustomize(anchor) {
      const items = typeof d.customizeItems === 'function' ? d.customizeItems() : [];
      if (!d.contextMenu || typeof d.contextMenu.show !== 'function' || !items.length) return false;
      d.contextMenu.show({ rootEl: nav, anchorEl: anchor, items, placement: 'above', ariaLabel: jt('chat.rightRail.customize', 'Customize panels') });
      return true;
    }

    function onClick(event) {
      const hit = event.target && event.target.closest ? event.target.closest(STOP_SELECTOR) : null;
      if (!hit || !nav.contains(hit)) return;
      stop = stopOf(hit);
      if (hit.hasAttribute('data-rail-action')) { openCustomize(hit); return; }
      if (typeof d.onActivate === 'function') d.onActivate(hit.getAttribute('data-rail-view'), hit);
    }

    nav.addEventListener('click', onClick);
    nav.addEventListener('keydown', onKeyDown);

    return {
      el: nav,
      render,
      focusView: (id) => focusStop('view:' + id),
      dispose() { nav.removeEventListener('click', onClick); nav.removeEventListener('keydown', onKeyDown); nav.remove(); },
    };
  }

  return { createChatRightRail, normalizeBadge, ICONS, viewLabels };
});
