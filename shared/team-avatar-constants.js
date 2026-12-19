'use strict';

// Closed allowlists for Team member chat avatar icons and colors.
// Shared by host member storage, wire validation, desktop client services, and renderer helpers.
// Raw SVG, CSS, or URLs never cross the wire; only these IDs (or null for default initial / neutral) are valid.

const AVATAR_ICONS = Object.freeze([
  'cat', 'fox', 'owl', 'frog', 'ghost', 'robot',
  'sprout', 'star', 'rocket', 'coffee', 'gem', 'flame',
]);

// Ordered to match Jenny's 8 Team Board presence hues (styles/board-team.css data-hue="0".."7").
const AVATAR_COLORS = Object.freeze([
  'indigo', 'cyan', 'amber', 'emerald', 'coral', 'violet', 'lime', 'orange',
]);

const ICON_SET = new Set(AVATAR_ICONS);
const COLOR_SET = new Set(AVATAR_COLORS);
const SAFE_WORD = /^[a-z][a-z0-9_]{0,31}$/u;

function isAvatarIcon(value) {
  return value === null || (typeof value === 'string' && ICON_SET.has(value));
}

function isAvatarColor(value) {
  return value === null || (typeof value === 'string' && COLOR_SET.has(value));
}

// Forward-compatible read decoders (Spec Section 5): allowlisted IDs pass through,
// null passes through, unknown safe-word IDs from a newer host degrade to null,
// and malformed/unsafe values return undefined (refused).
function readAvatarIcon(value) {
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  if (ICON_SET.has(value)) return value;
  return SAFE_WORD.test(value) ? null : undefined;
}

function readAvatarColor(value) {
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  if (COLOR_SET.has(value)) return value;
  return SAFE_WORD.test(value) ? null : undefined;
}

function avatarColorIndex(value) {
  return typeof value === 'string' ? AVATAR_COLORS.indexOf(value) : -1;
}

module.exports = {
  AVATAR_ICONS,
  AVATAR_COLORS,
  isAvatarIcon,
  isAvatarColor,
  readAvatarIcon,
  readAvatarColor,
  avatarColorIndex,
};
