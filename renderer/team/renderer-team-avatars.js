/* Team chat personal line-art icons and theme-token colors.
 * Pure, no DOM state. Renders 12 closed line-art 16x16 SVG icons (D1 B) and 8 theme-token hues (D2 A)
 * inside .team-avatar (30px chat rows) and .team-mini-avatar (20px People sidebar rows, D4 A), plus the
 * Settings > Team > You compact avatar button and expandable inline tray (D3 A). All interactive buttons
 * go through inventory.actionButton (no raw HTML button markup). Untrusted names pass through escapeHtml. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTeamAvatars = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) {
    return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d;
  };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  const ICONS = Object.freeze([
    { id: 'cat', label: () => jt('settings.team.avatar.icon.cat', 'Cat'), path: '<path d="M3 7V3l3 2h4l3-2v4a5 5 0 0 1-10 0z"/><circle cx="6.2" cy="8.2" r=".7" fill="currentColor"/><circle cx="9.8" cy="8.2" r=".7" fill="currentColor"/>' },
    { id: 'fox', label: () => jt('settings.team.avatar.icon.fox', 'Fox'), path: '<path d="M3 3l3 3h4l3-3v5l-5 5-5-5V3z"/><circle cx="6.5" cy="8" r=".7" fill="currentColor"/><circle cx="9.5" cy="8" r=".7" fill="currentColor"/>' },
    { id: 'owl', label: () => jt('settings.team.avatar.icon.owl', 'Owl'), path: '<path d="M4 4l2 1h4l2-1v6a4 4 0 0 1-8 0V4z"/><circle cx="6.3" cy="7.8" r="1.2"/><circle cx="9.7" cy="7.8" r="1.2"/>' },
    { id: 'frog', label: () => jt('settings.team.avatar.icon.frog', 'Frog'), path: '<circle cx="5.5" cy="5.5" r="2"/><circle cx="10.5" cy="5.5" r="2"/><path d="M3.5 7.5a4.5 4.5 0 0 0 9 0"/><path d="M6 10.5c1 .8 3 .8 4 0"/>' },
    { id: 'ghost', label: () => jt('settings.team.avatar.icon.ghost', 'Ghost'), path: '<path d="M4 13V7a4 4 0 0 1 8 0v6l-2-1.5L8 13l-2-1.5L4 13z"/><circle cx="6.5" cy="7.5" r=".7" fill="currentColor"/><circle cx="9.5" cy="7.5" r=".7" fill="currentColor"/>' },
    { id: 'robot', label: () => jt('settings.team.avatar.icon.robot', 'Robot'), path: '<rect x="3" y="5" width="10" height="8" rx="2"/><path d="M8 2v3"/><circle cx="6.2" cy="9" r=".8" fill="currentColor"/><circle cx="9.8" cy="9" r=".8" fill="currentColor"/>' },
    { id: 'sprout', label: () => jt('settings.team.avatar.icon.sprout', 'Sprout'), path: '<path d="M8 13V7"/><path d="M8 8C8 5 5.5 3.5 3 4c0 2.5 1.8 4 5 4z"/><path d="M8 9.5c0-2.2 2-3.5 5-3.5-.3 2.2-2 3.5-5 3.5z"/>' },
    { id: 'star', label: () => jt('settings.team.avatar.icon.star', 'Star'), path: '<path d="M8 2.2l1.7 3.6 3.9.5-2.9 2.7.7 3.9L8 11l-3.4 1.9.7-3.9L2.4 6.3l3.9-.5L8 2.2z"/>' },
    { id: 'rocket', label: () => jt('settings.team.avatar.icon.rocket', 'Rocket'), path: '<path d="M8 2c2.5 2 3 5 3 8l-3 2-3-2c0-3 .5-6 3-8z"/><path d="M5 10l-2 2v-3l2-1M11 10l2 2v-3l-2-1"/>' },
    { id: 'coffee', label: () => jt('settings.team.avatar.icon.coffee', 'Coffee'), path: '<path d="M3 6h8v4a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V6z"/><path d="M11 7h1.5a1.5 1.5 0 0 1 0 3H11"/><path d="M5.5 3.5v1M8.5 3.5v1"/>' },
    { id: 'gem', label: () => jt('settings.team.avatar.icon.gem', 'Gem'), path: '<path d="M5 3h6l2.5 3.5L8 13.5 2.5 6.5 5 3z"/><path d="M2.5 6.5h11"/>' },
    { id: 'flame', label: () => jt('settings.team.avatar.icon.flame', 'Flame'), path: '<path d="M8.5 2c1.5 2.5 3.5 4.2 3.5 7a4 4 0 0 1-8 0c0-1.8 1-3.2 2-4.2.2 1.2 1 1.7 1.5 1.7.5-1.5.5-3 1-4.5z"/>' },
  ]);

  // Ordered to match Jenny's 8 Team Board presence hues (styles/board-team.css data-hue="0".."7").
  const COLORS = Object.freeze([
    { id: 'indigo', label: () => jt('settings.team.avatar.color.indigo', 'Indigo') },
    { id: 'cyan', label: () => jt('settings.team.avatar.color.cyan', 'Cyan') },
    { id: 'amber', label: () => jt('settings.team.avatar.color.amber', 'Amber') },
    { id: 'emerald', label: () => jt('settings.team.avatar.color.emerald', 'Emerald') },
    { id: 'coral', label: () => jt('settings.team.avatar.color.coral', 'Coral') },
    { id: 'violet', label: () => jt('settings.team.avatar.color.violet', 'Violet') },
    { id: 'lime', label: () => jt('settings.team.avatar.color.lime', 'Lime') },
    { id: 'orange', label: () => jt('settings.team.avatar.color.orange', 'Orange') },
  ]);

  const ICON_MAP = new Map(ICONS.map((item) => [item.id, item]));
  const COLOR_INDEX = new Map(COLORS.map((item, idx) => [item.id, idx]));

  function inv() { return globalThis.inventory || {}; }
  const cleanIcon = (value) => (typeof value === 'string' && ICON_MAP.has(value) ? value : null);
  const cleanColor = (value) => (typeof value === 'string' && COLOR_INDEX.has(value) ? value : null);
  const colorIndex = (value) => (typeof value === 'string' && COLOR_INDEX.has(value) ? COLOR_INDEX.get(value) : -1);

  function avatarKey(member) {
    if (!member || typeof member !== 'object') return '';
    const icon = cleanIcon(member.avatar_icon ?? member.avatarIcon ?? member.icon);
    const color = cleanColor(member.avatar_color ?? member.avatarColor ?? member.color);
    return icon || color ? (icon || '') + ':' + (color || '') : '';
  }

  function spriteSvg(id) {
    const entry = cleanIcon(id) ? ICON_MAP.get(id) : null;
    if (!entry) return '';
    return '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
      + entry.path + '</svg>';
  }

  function initialOf(name, fallback = '') {
    const first = Array.from(String(name || '').trim())[0];
    return first || fallback;
  }

  // Chat row 30x30 tile (.team-avatar): Jenny keeps her accent 'J', former keeps hollow square.
  function avatarHtml(author) {
    if (!author || author.former) {
      return '<span class="team-avatar" data-former="true" aria-hidden="true"></span>';
    }
    if (author.jenny) {
      return '<span class="team-avatar" data-jenny="true" aria-hidden="true">' + escapeHtml(author.initial || 'J') + '</span>';
    }
    const icon = cleanIcon(author.avatarIcon ?? author.avatar_icon);
    const color = cleanColor(author.avatarColor ?? author.avatar_color);
    const inner = icon ? spriteSvg(icon) : escapeHtml(author.initial || initialOf(author.name));
    const attrs = (color ? ' data-color="' + color + '"' : '') + (icon ? ' data-icon="' + icon + '"' : '');
    return '<span class="team-avatar"' + attrs + ' aria-hidden="true">' + inner + '</span>';
  }

  // People sidebar & Overview 20x20 tile (.team-mini-avatar) with optional presence pip (D4 A).
  function miniAvatarHtml(member, { presence = '' } = {}) {
    const icon = cleanIcon(member && (member.avatar_icon ?? member.avatarIcon));
    const color = cleanColor(member && (member.avatar_color ?? member.avatarColor));
    const inner = icon ? spriteSvg(icon) : escapeHtml(initialOf(member && member.display_name));
    const pip = presence ? '<span class="team-dot team-mini-avatar__pip" data-p="' + escapeHtml(presence) + '" aria-hidden="true"></span>' : '';
    const attrs = (color ? ' data-color="' + color + '"' : '') + (icon ? ' data-icon="' + icon + '"' : '');
    return '<span class="team-mini-avatar"' + attrs + ' aria-hidden="true">' + inner + pip + '</span>';
  }

  // Settings > Team > You compact avatar button (D3 A), rendered via inventory.actionButton.
  function profileTriggerHtml({ teamId, index, name, icon, color, open, disabled, reason, teamLabel, attr = 'team-action' }) {
    const preview = avatarHtml({ name, initial: initialOf(name, '?'), avatarIcon: icon, avatarColor: color });
    const text = jt('settings.team.you.icon', 'Icon');
    const ariaLabel = teamLabel
      ? jt('settings.team.you.iconForTeam', 'Chat icon for {team}', { team: teamLabel })
      : jt('settings.team.you.iconButton', 'Choose chat icon and color');
    return inv().actionButton({
      plain: true,
      domId: 'teamProfileAvatarBtn-' + index,
      className: 'team-avatar-btn',
      disabled: Boolean(disabled),
      ariaExpanded: Boolean(open && !disabled),
      ariaControls: 'teamProfileAvatarTray-' + index,
      ariaLabel,
      ...(reason ? { title: reason } : { title: ariaLabel }),
      dataset: { [attr]: 'profile-avatar-toggle', 'team-id': teamId },
      trustedHtml: preview + '<span>' + escapeHtml(text) + '</span>',
    });
  }

  // Settings > Team > You expandable inline picker tray (D3 A) & Overview modal body (D1 B).
  function profileTrayHtml({ teamId, index, name, icon, color, disabled, attr = 'team-action', modal = false }) {
    const pickedIcon = cleanIcon(icon);
    const pickedColor = cleanColor(color);
    const letter = initialOf(name, '?');
    const displayName = String(name || '').trim() || jt('settings.team.you.previewName', 'You');
    const previewTile = avatarHtml({ name: displayName, initial: letter, avatarIcon: pickedIcon, avatarColor: pickedColor });
    const resetDisabled = Boolean(disabled) || (!pickedIcon && !pickedColor);
    const resetBtn = inv().actionButton({
      plain: true,
      className: 'team-avatar-reset',
      label: jt('settings.team.you.iconReset', 'Reset to initial'),
      disabled: resetDisabled,
      dataset: { [attr]: 'profile-avatar-reset', 'team-id': teamId },
    });

    const initialLabel = jt('settings.team.avatar.initial', 'Initial ({letter})', { letter });
    const iconBtns = [
      inv().actionButton({
        plain: true,
        className: 'team-sprite-opt',
        ariaLabel: initialLabel,
        title: initialLabel,
        ariaPressed: pickedIcon === null,
        disabled: Boolean(disabled),
        dataset: { [attr]: 'profile-avatar-icon', 'team-id': teamId, icon: '', value: '' },
        trustedHtml: escapeHtml(letter),
      }),
      ...ICONS.map((entry) => {
        const label = entry.label();
        return inv().actionButton({
          plain: true,
          className: 'team-sprite-opt',
          ariaLabel: label,
          title: label,
          ariaPressed: pickedIcon === entry.id,
          disabled: Boolean(disabled),
          dataset: { [attr]: 'profile-avatar-icon', 'team-id': teamId, icon: entry.id, value: entry.id },
          trustedHtml: spriteSvg(entry.id),
        });
      }),
    ].join('');

    const neutralLabel = jt('settings.team.avatar.color.default', 'Neutral');
    const colorBtns = [
      inv().actionButton({
        plain: true,
        className: 'team-color-opt',
        ariaLabel: neutralLabel,
        title: neutralLabel,
        ariaPressed: pickedColor === null,
        disabled: Boolean(disabled),
        dataset: { [attr]: 'profile-avatar-color', 'team-id': teamId, color: 'default', value: 'default' },
        trustedHtml: '',
      }),
      ...COLORS.map((entry) => {
        const label = entry.label();
        return inv().actionButton({
          plain: true,
          className: 'team-color-opt',
          ariaLabel: label,
          title: label,
          ariaPressed: pickedColor === entry.id,
          disabled: Boolean(disabled),
          dataset: { [attr]: 'profile-avatar-color', 'team-id': teamId, color: entry.id, value: entry.id },
          trustedHtml: '',
        });
      }),
    ].join('');

    const trayAttr = pickedColor ? ' data-color="' + pickedColor + '"' : '';
    const trayClass = ['team-avatar-tray', modal ? 'team-avatar-tray--modal' : ''].filter(Boolean).join(' ');
    return '<div class="' + trayClass + '" id="teamProfileAvatarTray-' + index + '" data-team-avatar-tray="' + escapeHtml(teamId) + '"' + trayAttr + '>'
      + '<div class="team-avatar-tray__head">'
      + '<div class="team-avatar-tray__preview">' + previewTile
      + '<div class="team-avatar-tray__meta"><b dir="auto">' + escapeHtml(displayName) + '</b><span>' + escapeHtml(jt('settings.team.you.previewHint', 'Preview in chat')) + '</span></div></div>'
      + resetBtn + '</div>'
      + '<div class="team-avatar-row" role="group" aria-label="' + escapeHtml(jt('settings.team.you.iconGroup', 'Chat icon')) + '">'
      + '<span class="team-avatar-row__label">' + escapeHtml(jt('settings.team.you.icon', 'Icon')) + '</span>' + iconBtns + '</div>'
      + '<div class="team-avatar-row" role="group" aria-label="' + escapeHtml(jt('settings.team.you.colorGroup', 'Chat color')) + '">'
      + '<span class="team-avatar-row__label">' + escapeHtml(jt('settings.team.you.color', 'Color')) + '</span>' + colorBtns + '</div>'
      + '</div>';
  }

  return {
    ICONS,
    COLORS,
    cleanIcon,
    cleanColor,
    colorIndex,
    avatarKey,
    spriteSvg,
    avatarHtml,
    miniAvatarHtml,
    profileTriggerHtml,
    profileTrayHtml,
  };
});
