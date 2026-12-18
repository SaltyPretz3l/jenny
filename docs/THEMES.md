# Themes and Palettes

Jenny themes the shell through built-in palettes: a `styles/palette-<id>.css`
file registered in the renderer and shipped in a Jenny build. A palette
restyles the whole shell, including shared surfaces, widgets, effects, and
editor chrome. Typography and motion are not palette concerns; they come from
the shared foundation tokens. There is no installable theme package.

## Contributing a built-in palette

Jenny currently has twelve `styles/palette-*.css` files:

```text
palette-aurora.css  palette-chalk.css  palette-darkroom.css  palette-jenny-day.css
palette-jenny-night.css  palette-lexicon.css  palette-obsidian.css  palette-paper.css
palette-pewter.css  palette-rocko.css  palette-slate.css  palette-woolly.css
```

`midnight` is the thirteenth registered palette; its baseline lives in
[`styles/foundation.css`](../styles/foundation.css), not `palette-midnight.css`.
Chalk is the light twin of Slate. Signal was retired on 2026-11-09; a stored
`signal` id loads as `obsidian`.

1. **Create the palette stylesheet.**

   Create `styles/palette-<id>.css` and start it with:

   ```css
   :root[data-palette="<id>"] {
     color-scheme: dark;
     /* Retuned custom properties. */
   }
   ```

   Use `color-scheme: light` for a light palette. The safest template is
   [`styles/palette-jenny-night.css`](../styles/palette-jenny-night.css) for a
   layered dark palette, [`styles/palette-slate.css`](../styles/palette-slate.css)
   for a flat dark one and [`styles/palette-paper.css`](../styles/palette-paper.css)
   for a light one: copy it wholesale, change the selector, and retune every
   value. A palette sheet must be complete. If you drop a custom property, CSS
   silently inherits the foundation `:root` value, which leaves Midnight's
   blue-violet values in an otherwise custom palette, so
   `tests/palette-token-parity.test.js` fails the build when a sheet omits a
   token another sheet sets (see "Gates your change must pass").

   A light sheet also sets the five `--sprite-dot-active`, `-warn`, `-error`,
   `-ok` and `-muted` tokens (the timeline activity dot's status strokes), each
   at 3:1 or better on its `--bg-base`; `styles/chat-sprite-dot.css` holds only
   the dark-palette defaults.

   Run `tests/palette-token-parity.test.js` before reviewing colors: it names
   every token the new sheet is missing. Review selectors and
   reduced-motion/fallback blocks separately; the gate checks only declarations.

   Palettes never set font sizes. Every text size resolves through the role
   tokens in `styles/foundation.css` (`--font-size-caption` 12px,
   `--font-size-footnote` 13px, `--font-size-code` 13px, `--font-size-body`
   14px, `--font-size-prose` 16px, `--font-size-heading` 16px,
   `--font-size-title` 20px at `--font-scale` 1; the Default preset is 1.2,
   Small 1.1, Large 1.3), each `calc(Npx * var(--font-scale, 1))` so the
   single Text size preference is the only runtime multiplier. Chat
   code, tool-output, and artifact code sizing uses `--tl-font-code`, an alias
   of `--font-size-code`. A palette must not redefine any `--font-size-*` or
   `--tl-font-*` token.

2. **Register the palette ID.**

   Add an entry to `PALETTE_PRESETS` in
   [`shared/appearance-utils.js`](../shared/appearance-utils.js).
   `normalizePaletteId` accepts only keys present in that collection (plus the
   retired ids in `PALETTE_ALIASES`), so an unregistered ID normalizes to the
   fallback palette. Give the entry `scheme: 'light'` or `scheme: 'dark'`; it
   must equal the `color-scheme` the sheet declares (a test pins this).
   `applyAppearanceToDocument` writes it as `<html data-scheme>` beside
   `data-palette`, and `resolvePaletteScheme(id)` returns it. Style anything
   that depends on light or dark against `:root[data-scheme="light"]`, never a
   hand-kept list of palette names: the shared light ANSI set in
   `styles/ide-terminal-theme.css` and the Composer holo blend in
   `styles/chat-composer.css` already do, and Mermaid reads the same stamp.
   The boot-curtain colours table (`PALETTE_BOOT_COLORS`) needs a row too.

   The source has no `PALETTE_MOTION_DEFAULTS`; motion is applied as
   `data-motion="standard"`. Optionally add a `THEME_BUNDLES` entry to combine
   palette, typography, surface effect, and Composer holo choices.

3. **Register the stylesheet for lazy loading in cascade order.**

   Palettes are not statically `@import`ed in `styles.css`. Instead, add `<id>`
   to `PALETTE_IDS` in
   [`renderer/shared/stylesheet-manifest.js`](../renderer/shared/stylesheet-manifest.js)
   (which generates the lazy `palettes` run at the `after-motion` slot, right
   after `styles/motion.css` and before `styles.css`). Only the active palette
   loads at boot (from `theme-bootstrap.js`); switching palettes waits for its
   sheet to load into the same cascade position.

   [`styles/foundation.css`](../styles/foundation.css) is linked in `<head>`
   ahead of the boot curtain and `styles.css`. The exact cascade order pinned by
   [`tests/foundation-widget-tokens.test.js`](../tests/foundation-widget-tokens.test.js)
   is the first three non-team entries in `stylesheet-manifest.js` `CASCADE`:

   ```text
   styles/foundation-widget-tokens.css
   styles/motion.css
   styles/palette-paper.css
   ```

   Do not insert a new palette before `paper` in `PALETTE_IDS` or disturb those
   positions. The test does not prescribe the order among later palette IDs.

4. **Verify startup-overlay behavior.**

   In the current source,
   [`styles/startup-overlay.css`](../styles/startup-overlay.css) has one generic
   `:root` block derived from `--bg-base`, `--accent`, `--accent-cyan`, and
   `--text-bright`. It has no per-palette blocks or hardcoded palette colors,
   so adding such a block is not part of the current palette contract.

   Check the overlay after retuning those tokens. Explicit palette startup
   overrides would be a new contract requiring separate tests.

5. **Define syntax colors.**

   Every palette sets these eight variables (the parity gate requires them in
   each sheet and in `foundation.css`):

   ```text
   --syntax-keyword   --syntax-string    --syntax-comment  --syntax-number
   --syntax-function  --syntax-type      --syntax-variable --syntax-constant
   ```

   [`renderer-ide-theme-bridge.js`](../renderer/features/renderer-ide-theme-bridge.js)
   reads the active palette's computed custom properties, converts them into
   Monaco token rules, defines the global `jenny` theme, and reapplies it when
   `data-palette` changes. Missing or unparseable syntax slots are skipped.
   When no syntax variables resolve, Monaco inherits the built-in base theme:
   `vs` for a light resolved background or `vs-dark` for a dark one.

6. **Do not change Electron configuration for the palette.**

   Appearance preferences are renderer-local. The canonical key is
   `jenny.appearance.v2`; the renderer loads and saves it through
   `window.localStorage`, then writes `data-palette` on the document root.
   Adding a registered palette needs no IPC change and no `CONFIG_VERSION`
   bump.

## Gates your change must pass

Run focused tests from the repository root:

```powershell
node scripts/run-node-tests-safe.js tests/palette-token-parity.test.js
node scripts/run-node-tests-safe.js tests/palette-contrast-matrix.test.js
node scripts/run-node-tests-safe.js tests/palette-muted-contrast.test.js
node scripts/run-node-tests-safe.js tests/appearance-utils.test.js
npm run check:policy
```

[`tests/palette-token-parity.test.js`](../tests/palette-token-parity.test.js)
requires every sheet to set every token any sheet sets, except the light-only
tokens (`LIGHT_ONLY_TOKENS`, required of light sheets only) and the optional
`--text-link` and `--text-active`. Every sheet and `foundation.css` must set
the eight `--syntax-*` tokens, and no sheet may set a token nothing reads.

[`tests/palette-contrast-matrix.test.js`](../tests/palette-contrast-matrix.test.js)
(helpers in `tests/helpers/palette-css.js`) checks every palette and Midnight:
`--text-secondary` and `--text-muted` reach 4.5:1 on the base, surface,
surface-2, panel and sidebar backgrounds and secondary is never fainter than
muted; the composer placeholder and meta colours reach 4.5:1 on every stop of
the composer fill; button labels reach 4.5:1 (the send icon 3:1) on their
fills; `--accent` reaches 3:1 on the five backgrounds unless the sheet sets
literal `--text-link` and `--text-active` at 4.5:1; and the editor colours
reach 4.5:1 on `--bg-base` (comments 3:1). Fix a sheet when it fails; do not
edit the gate.

[`tests/palette-muted-contrast.test.js`](../tests/palette-muted-contrast.test.js)
discovers every `palette-*.css` file. It requires literal hexadecimal
`--text-muted` and `--text-decorative` values, then requires
`--text-muted` to reach at least `4.5:1` against every literal core background
the file defines: `--bg-base`, `--bg-surface`, `--bg-surface-2`, and
`--bg-panel`. It does not set a contrast floor for `--text-decorative`.

[`tests/appearance-utils.test.js`](../tests/appearance-utils.test.js) snapshots
the complete ordered palette ID list. Add your ID to that expected list as
well as to `PALETTE_PRESETS`. A second assertion derives light palettes by
filtering the registered IDs whose palette files contain
`color-scheme: light`; it expects exactly `chalk`, `paper`, `woolly`, and
`jenny-day` today. A new dark palette is excluded automatically by that filter
and must not be added to the light-palette expectation. A new light palette
must be. A third test pins each preset's `scheme` to its sheet's
`color-scheme` and the `data-scheme` stamp.

`npm run check:policy` runs the repository policy suite, including documentation
link and dangling-reference checks relevant to this guide.

Static gates do not prove visual completeness. Review the shell and overlay in
normal and reduced-motion states after they pass.

## Troubleshooting

### The palette renders with blue-violet remnants

One or more custom properties are absent from your palette block, so CSS falls
back to the Midnight values in `styles/foundation.css`. Diff the `--token`
names against `palette-jenny-night.css`, then retune the missing declarations.

### The splash screen has the wrong color

The current startup overlay derives its colors from the active palette's
`--bg-base`, `--accent`, `--accent-cyan`, and `--text-bright`. Check those
values and confirm the palette stylesheet loads before `startup-overlay.css`.
There is no current per-palette startup block to repair.

### Monaco does not match the palette

Define the eight optional `--syntax-*` variables in the active palette using
colors the bridge can parse. Without them, Monaco intentionally inherits its
base syntax theme even though editor backgrounds and chrome still follow the
resolved palette roles.
