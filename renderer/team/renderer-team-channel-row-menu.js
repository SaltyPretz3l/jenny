/* The Team column's channel and direct conversation rows: their context menu (TEAM_CHAT_PARITY_GAPS item 14; row 259
 * C5/C8). A right-click, Shift+F10 or the Menu key on a row (`[data-team-channel]`) opens the inventory context menu:
 * - Direct conversations (`kind: 'dm'`): Mark read, Mark unread, Notifications submenu (All messages / Mentions only /
 *   Muted), and Export conversation… — never channel-only items (Rename, Archive, Copy link).
 * - Channels, project channels (`kind: 'project'`) and project sub-channels (`kind: 'project_sub'`): Mark read, Mark
 *   unread, Notifications submenu, Rename channel, Edit topic (when editable), Daily summary… (when permitted), Archive /
 *   Unarchive, Export conversation…, Copy link (with toast feedback), and Delete channel… (when permitted).
 * Created by the channel menu's controller (renderer-team-channel-menu.js); every optional callback is fail-soft.
 * Names are other members' text: they reach the menu as text, never markup. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTeamChannelRowMenu = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const ROW = '[data-team-channel]';
  const isMenuKey = (event) => event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey);
  const rowOf = (target) => (target && typeof target.closest === 'function' ? target.closest(ROW) : null);

  // `deps`: container(), team(), chat(), channels, channelActions(row, team, nameOf), nameOf(teamId) -> (memberId) => name,
  // show(teamId, channelId), rename(team, row), archive(team, row, on), note(text), plus optional editTopic(team, row),
  // briefWhy(row, team), openBrief(team, row), deleteChannel(team, row), markUnread(team, row, seq),
  // notifyLevel(team, row), setNotifyLevel(team, row, level), exportConversation(team, row), toast(text).
  function createRowMenu(deps) {
    let openFor = ''; // the channel id whose menu is open
    let listening = null; // the container the contextmenu listener is on
    const menuApi = () => (globalThis.inventory && globalThis.inventory.contextMenu) || globalThis.inventoryContextMenu || null;

    function titleOf(team, row) {
      if (!deps.channels.isDirect(row)) return '#' + deps.channels.channelName(row.channel_id, team.team_id);
      const name = deps.nameOf(team.team_id);
      const former = jt('team.chat.formerMember', 'Former member');
      return deps.channels.namesText(deps.channels.others(row, team.member_id).map((id) => name(id) || former));
    }

    function notifyFeedback(text, isError = false) {
      if (!text) return;
      if (!isError && typeof deps.toast === 'function') { deps.toast(text); return; }
      if (typeof deps.note === 'function') { deps.note(text); return; }
      if (typeof deps.toast === 'function') deps.toast(text);
    }

    async function copyLink(team, row) {
      const link = globalThis.rendererTeamLink || (typeof require === 'function' ? require('./renderer-team-link') : null);
      const token = link ? link.build({ teamId: team.team_id, channelId: row.channel_id }) : '';
      const clipboard = globalThis.window && globalThis.window.jennyShell && globalThis.window.jennyShell.clipboard;
      let ok;
      try { ok = Boolean(token && clipboard && typeof clipboard.writeText === 'function') && (await clipboard.writeText(token), true); } catch (_error) { ok = false; }
      if (ok) notifyFeedback(jt('team.link.copied', 'Link copied'), false);
      else notifyFeedback(jt('team.link.copyFailed', 'The link could not be copied.'), true);
    }

    async function setNotify(team, row, level) {
      if (typeof deps.setNotifyLevel === 'function') {
        await deps.setNotifyLevel(team, row, level);
        return;
      }
      const chat = deps.chat && deps.chat();
      if (!chat || typeof chat.setNotify !== 'function') return;
      const answer = await chat.setNotify(team.team_id, row.channel_id, level);
      if (answer && answer.ok === false) {
        const words = globalThis.rendererSettingsTeamStrings || (typeof require === 'function' ? (() => { try { return require('../shell/renderer-settings-team-strings'); } catch (_e) { return null; } })() : null);
        notifyFeedback(words && typeof words.errorText === 'function' ? words.errorText(answer.error) : jt('team.channels.notifyFailed', 'Notification setting could not be updated.'), true);
      }
    }

    function notifyItemFor(team, row) {
      const level = (typeof deps.notifyLevel === 'function' ? deps.notifyLevel(team, row) : row.notify) || 'all';
      return {
        value: 'notifications',
        label: jt('team.channels.rowMenu.notifications', 'Notifications'),
        items: [
          { value: 'notify-all', label: jt('team.chat.notify.all', 'All messages'), checked: level === 'all', action: () => { void setNotify(team, row, 'all'); } },
          { value: 'notify-mentions', label: jt('team.chat.notify.mentions', 'Mentions only'), checked: level === 'mentions', action: () => { void setNotify(team, row, 'mentions'); } },
          { value: 'notify-none', label: jt('team.channels.rowMenu.muted', 'Muted'), checked: level === 'none', action: () => { void setNotify(team, row, 'none'); } },
        ],
      };
    }

    // The menu's items for one row; DM rows get DM-only items, channels keep their role rules.
    function itemsFor(team, row) {
      const direct = deps.channels.isDirect(row);
      const unread = row.unread > 0 || row.unread_capped === true;
      const seq = Number.isSafeInteger(row.last_seq) && row.last_seq > 0 ? row.last_seq : 0;
      const off = (reason) => (reason ? { disabled: true, description: reason } : {});
      const unreadReason = unread ? jt('team.channels.rowMenu.alreadyUnread', 'Already unread.')
        : (!seq ? jt('team.channels.rowMenu.noMessages', 'No messages to mark unread.') : '');
      const doExport = typeof deps.exportConversation === 'function'
        ? () => deps.exportConversation(team, row)
        : (typeof deps.exportChannel === 'function' ? () => deps.exportChannel(team.team_id, row.channel_id) : null);

      const common = [
        { value: 'mark-read', label: jt('team.channels.rowMenu.markRead', 'Mark read'), ...off(unread && seq ? '' : jt('team.channels.rowMenu.nothingUnread', 'Nothing unread.')),
          action: () => { const chat = deps.chat && deps.chat(); if (chat && typeof chat.markRead === 'function') chat.markRead(team.team_id, row.channel_id, seq); } },
        { value: 'mark-unread', label: jt('team.acts.unread', 'Mark unread'), ...off(unreadReason),
          action: () => {
            if (typeof deps.markUnread === 'function') { void deps.markUnread(team, row, seq); return; }
            const chat = deps.chat && deps.chat();
            if (chat && typeof chat.markUnread === 'function') void chat.markUnread(team.team_id, row.channel_id, seq);
          } },
        notifyItemFor(team, row),
      ];

      if (direct) {
        if (doExport) common.push({ separator: true }, { value: 'export', label: jt('team.channels.rowMenu.export', 'Export conversation…'), action: () => doExport() });
        return common;
      }

      const can = deps.channelActions(row, team, deps.nameOf(team.team_id));
      const archive = row.archived
        ? { value: 'unarchive', label: jt('team.channels.menu.unarchive', 'Unarchive'), ...off(can.unarchive), action: () => deps.archive && deps.archive(team, row, false) }
        : { value: 'archive', label: jt('team.channels.menu.archive', 'Archive channel'), ...off(can.archive), action: () => deps.archive && deps.archive(team, row, true) };

      const items = [
        ...common,
        { separator: true },
        { value: 'rename', label: jt('team.channels.menu.rename', 'Rename channel'), ...off(can.rename), action: () => deps.rename && deps.rename(team, row) },
      ];
      if (typeof deps.editTopic === 'function' && !can.topic) {
        items.push({ value: 'topic', label: jt('team.channels.menu.topic', 'Edit topic'), action: () => deps.editTopic(team, row) });
      }
      const briefBlocked = typeof deps.briefWhy === 'function' ? deps.briefWhy(row, team) : '';
      if (typeof deps.openBrief === 'function' && !briefBlocked) {
        items.push({ value: 'brief', label: jt('team.summary.menu', 'Daily summary…'), action: () => deps.openBrief(team, row) });
      }
      items.push(archive, { separator: true });
      if (doExport) items.push({ value: 'export', label: jt('team.channels.rowMenu.export', 'Export conversation…'), action: () => doExport() });
      items.push({ value: 'copy-link', label: jt('team.link.copyLabel', 'Copy link'), action: () => copyLink(team, row) });
      if (typeof deps.deleteChannel === 'function' && !can.delete) {
        items.push({ separator: true }, { value: 'delete', label: jt('team.channels.menu.delete', 'Delete channel…'), danger: true, action: () => deps.deleteChannel(team, row) });
      }
      return items;
    }

    function open(el, where) {
      const team = deps.team();
      const api = menuApi();
      const row = team && el ? deps.chat().channel(team.team_id, el.dataset.teamChannel) : null;
      if (!row || !api || typeof api.show !== 'function' || !(deps.channels.isDirect(row) || deps.channels.isCustom(row) || deps.channels.isProject(row) || deps.channels.isSub(row) || row.kind === 'team')) return false;
      const id = row.channel_id;
      openFor = id;
      api.show({ ...where, rootEl: el, restoreFocusTo: el, className: 'team-channel-menu', heading: titleOf(team, row), items: itemsFor(team, row),
        ariaLabel: deps.channels.isDirect(row) ? jt('team.channels.rowMenu.dmLabel', 'Conversation options') : jt('team.channels.menu.label', 'Channel options'),
        onHide: () => {
          openFor = '';
          // A redraw while the menu was open replaced the row: the focus goes to the new one, only if nothing took it.
          const doc = el.ownerDocument;
          const root = deps.container();
          const again = !el.isConnected && root ? [...root.querySelectorAll(ROW)].find((r) => r.dataset.teamChannel === id) : null;
          if (again && doc.activeElement === doc.body) again.focus({ preventScroll: true });
        } });
      return true;
    }

    // Right-click. The contextmenu event the Menu key raises after its keydown opened the menu is the same ask.
    function onContextMenu(event) {
      const el = rowOf(event.target);
      if (!el || !deps.container() || !deps.container().contains(el)) return;
      if (event.button !== 2 && openFor === el.dataset.teamChannel) { event.preventDefault(); return; }
      if (open(el, { anchorX: event.clientX, anchorY: event.clientY })) event.preventDefault();
    }

    // Shift+F10 and the Menu key on a focused row; true when the key was one and a menu opened.
    function onKey(event) {
      if (!isMenuKey(event)) return false;
      const el = rowOf(event.target);
      if (!el || el !== event.target || !deps.container() || !deps.container().contains(el)) return false;
      if (!open(el, { anchorEl: el })) return false;
      event.preventDefault();
      return true;
    }

    // The tab registers its listeners once; this one rides on the container the first time the controller reads.
    function attach() {
      const container = deps.container();
      if (container === listening) return;
      dispose();
      if (!container) return;
      container.addEventListener('contextmenu', onContextMenu);
      listening = container;
    }

    function dispose() {
      if (listening) listening.removeEventListener('contextmenu', onContextMenu);
      listening = null;
      if (openFor) {
        openFor = '';
        const api = menuApi();
        if (api && typeof api.hide === 'function') api.hide({ restoreFocus: false });
      }
    }

    return { attach, onKey, dispose };
  }

  return { createRowMenu };
});
