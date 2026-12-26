'use strict';

// Static readers for the palette sheets, shared by the palette gates.
// A palette is `styles/palette-<id>.css`; Midnight has no sheet of its own and
// is the foundation defaults (`foundation.css` + `foundation-widget-tokens.css`).

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const STYLES_DIR = path.join(ROOT, 'styles');
const FOUNDATION_FILES = ['foundation.css', 'foundation-widget-tokens.css'];

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

// First declaration wins: a palette sheet's main block comes first, and the
// foundation `:root` block comes before any scoped override.
function readDeclarations(css) {
  const tokens = new Map();
  const pattern = /(--[a-z0-9-]+)\s*:\s*([^;{}]+);/g;
  const body = stripComments(css);
  let match = pattern.exec(body);
  while (match) {
    if (!tokens.has(match[1])) tokens.set(match[1], match[2].trim().replace(/\s+/g, ' '));
    match = pattern.exec(body);
  }
  return tokens;
}

function readFoundationTokens() {
  const tokens = new Map();
  for (const file of FOUNDATION_FILES) {
    for (const [name, value] of readDeclarations(fs.readFileSync(path.join(STYLES_DIR, file), 'utf8'))) {
      if (!tokens.has(name)) tokens.set(name, value);
    }
  }
  return tokens;
}

function readPaletteSheets() {
  return fs.readdirSync(STYLES_DIR)
    .filter((name) => /^palette-.+\.css$/.test(name))
    .sort()
    .map((file) => {
      const css = fs.readFileSync(path.join(STYLES_DIR, file), 'utf8');
      const scheme = stripComments(css).match(/color-scheme:\s*(light|dark)\s*;/);
      return {
        id: file.replace(/^palette-|\.css$/g, ''),
        file,
        scheme: scheme ? scheme[1] : null,
        tokens: readDeclarations(css),
      };
    });
}

// Every palette as the app resolves it: its own tokens over the foundation defaults.
function readResolvedPalettes() {
  const foundation = readFoundationTokens();
  const palettes = [{ id: 'midnight', file: 'foundation.css', scheme: 'dark', tokens: foundation, table: foundation }];
  for (const sheet of readPaletteSheets()) {
    palettes.push({ ...sheet, table: new Map([...foundation, ...sheet.tokens]) });
  }
  return palettes;
}

function resolveValue(table, token, depth = 0) {
  const value = table.get(token);
  if (value === undefined || depth > 8) return null;
  const alias = value.match(/^var\((--[a-z0-9-]+)\)$/);
  return alias ? resolveValue(table, alias[1], depth + 1) : value;
}

// Every colour literal in a value, in order, as { r, g, b, a }.
function readColors(value) {
  const colors = [];
  const pattern = /#([0-9a-fA-F]{3,8})\b|rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([0-9.]+)\s*)?\)/g;
  let match = pattern.exec(value || '');
  while (match) {
    if (match[1]) {
      const raw = match[1];
      const full = raw.length <= 4 ? raw.split('').map((c) => c + c).join('') : raw;
      colors.push({
        r: parseInt(full.slice(0, 2), 16),
        g: parseInt(full.slice(2, 4), 16),
        b: parseInt(full.slice(4, 6), 16),
        a: full.length === 8 ? parseInt(full.slice(6, 8), 16) / 255 : 1,
      });
    } else {
      colors.push({ r: Number(match[2]), g: Number(match[3]), b: Number(match[4]), a: match[5] === undefined ? 1 : Number(match[5]) });
    }
    match = pattern.exec(value || '');
  }
  return colors;
}

function composite(color, backdrop) {
  const mix = (top, under) => Math.round(top * color.a + under * (1 - color.a));
  return { r: mix(color.r, backdrop.r), g: mix(color.g, backdrop.g), b: mix(color.b, backdrop.b), a: 1 };
}

function channelToLinear(value) {
  const scaled = value / 255;
  return scaled <= 0.03928 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance({ r, g, b }) {
  return 0.2126 * channelToLinear(r) + 0.7152 * channelToLinear(g) + 0.0722 * channelToLinear(b);
}

function contrastRatio(a, b) {
  const lumA = relativeLuminance(a);
  const lumB = relativeLuminance(b);
  return (Math.max(lumA, lumB) + 0.05) / (Math.min(lumA, lumB) + 0.05);
}

// The single opaque colour a token resolves to, or null when it is not one literal.
function readSolid(table, token) {
  const colors = readColors(resolveValue(table, token));
  return colors.length === 1 && colors[0].a === 1 ? colors[0] : null;
}

// Colour forms readColors cannot read. A fill that uses one fails loudly rather
// than having that stop skipped.
const UNREADABLE_FILL = /var\(|color-mix\(|hsla?\(|okl(?:ch|ab)\(|rgba?\([^,)]*\)|\btransparent\b/;

// oklch(from <colour> min|max(l, N) c|calc(c * K) h): a colour's lightness clamped, its hue kept.
function clampLightness(color, bound, limit, chromaScale) {
  const [r, g, b] = [color.r, color.g, color.b].map(channelToLinear);
  const lms = [
    0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b,
    0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b,
    0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b,
  ].map(Math.cbrt);
  const lightness = Math[bound](0.2104542553 * lms[0] + 0.793617785 * lms[1] - 0.0040720468 * lms[2], limit);
  const A = chromaScale * (1.9779984951 * lms[0] - 2.428592205 * lms[1] + 0.4505937099 * lms[2]);
  const B = chromaScale * (0.0259040371 * lms[0] + 0.7827717662 * lms[1] - 0.808675766 * lms[2]);
  const [l, m, s] = [
    lightness + 0.3963377774 * A + 0.2158037573 * B,
    lightness - 0.1055613458 * A - 0.0638541728 * B,
    lightness - 0.0894841775 * A - 1.291485548 * B,
  ].map((value) => value ** 3);
  const channel = (linear) => {
    const v = Math.min(1, Math.max(0, linear));
    return Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055));
  };
  return {
    r: channel(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    g: channel(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    b: channel(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
    a: color.a,
  };
}

// Resolve a CSS colour expression including var() aliases and nested
// color-mix(in srgb, ...) expressions to one { r, g, b, a } value, or null.
function resolveColorExpr(table, expr, depth = 0) {
  if (!expr || depth > 10) return null;
  const trimmed = String(expr).trim();
  const alias = trimmed.match(/^var\(\s*(--[a-z0-9-]+)\s*\)$/);
  if (alias) return resolveColorExpr(table, table.get(alias[1]), depth + 1);
  const clamp = trimmed.match(/^oklch\(from (var\([^)]+\)) (min|max)\(l, ([0-9.]+)\) (?:c|calc\(c \* ([0-9.]+)\)) h\)$/);
  if (clamp) {
    const source = resolveColorExpr(table, clamp[1], depth + 1);
    return source && clampLightness(source, clamp[2], Number(clamp[3]), Number(clamp[4] || 1));
  }
  const mix = trimmed.match(/^color-mix\(\s*in\s+srgb\s*,\s*(.+?)\s+([0-9.]+)%\s*,\s*(.+?)(?:\s+([0-9.]+)%)?\s*\)$/);
  if (mix) {
    const first = resolveColorExpr(table, mix[1], depth + 1);
    const p1 = Number(mix[2]) / 100;
    const isTransparent = mix[3].trim() === 'transparent';
    const second = isTransparent ? { r: 0, g: 0, b: 0, a: 0 } : resolveColorExpr(table, mix[3], depth + 1);
    const p2 = mix[4] !== undefined ? Number(mix[4]) / 100 : (1 - p1);
    if (!first || !second) return null;
    if (isTransparent) return { r: first.r, g: first.g, b: first.b, a: first.a * p1 };
    const a1 = first.a * p1;
    const a2 = second.a * p2;
    const alpha = a1 + a2;
    if (alpha <= 0) return { r: 0, g: 0, b: 0, a: 0 };
    return {
      r: Math.round((first.r * a1 + second.r * a2) / alpha),
      g: Math.round((first.g * a1 + second.g * a2) / alpha),
      b: Math.round((first.b * a1 + second.b * a2) / alpha),
      a: Math.min(1, alpha),
    };
  }
  const colors = readColors(trimmed);
  return colors.length === 1 ? colors[0] : null;
}

function resolveColor(table, token) {
  return resolveColorExpr(table, table.get(token));
}

function flattenOn(color, backdrop) {
  if (!color || !backdrop) return null;
  return color.a >= 1 ? color : composite(color, backdrop);
}

// Every colour stop of a fill token, flattened onto the palette's card surface.
function readFillStops(table, token) {
  const value = resolveValue(table, token) || '';
  if (UNREADABLE_FILL.test(value)) throw new Error(`${token}: the contrast gate cannot read "${value}"`);
  const backdrop = readSolid(table, '--bg-surface');
  return readColors(value).map((color) => (color.a === 1 ? color : composite(color, backdrop)));
}

// The [name, value] pairs of the --tok-* code colours one rule of code-syntax-tokens.css sets.
function readCodeTokens(selector) {
  const css = fs.readFileSync(path.join(ROOT, 'styles', 'code-syntax-tokens.css'), 'utf8');
  const body = css.slice(css.indexOf(`${selector} {`)).split('}')[0].replace(/\/\*[\s\S]*?\*\//g, '');
  return [...body.matchAll(/(--tok-[a-z]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]);
}

function readTeamAvatarsCss() {
  return fs.readFileSync(path.join(ROOT, 'styles', 'team-avatars.css'), 'utf8');
}

module.exports = {
  ROOT,
  composite,
  contrastRatio,
  flattenOn,
  readCodeTokens,
  readColors,
  readFillStops,
  readFoundationTokens,
  readPaletteSheets,
  readResolvedPalettes,
  readSolid,
  readTeamAvatarsCss,
  resolveColor,
  resolveColorExpr,
  resolveValue,
  stripComments,
};
