/* global window */

/* renderer/features/renderer-monaco-editor-utils-fonts.js - Monaco's code face
 * and size: the app mono token, the one code font size axis, the typography
 * observer that retunes live editors, and the IDE font binding. Split out of
 * renderer-monaco-editor-utils.js (row 236 W3.4), which re-exposes the public ones.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-monaco-editor-utils-loader'));
    return;
  }
  root.rendererMonacoEditorUtilsFonts = factory(root.rendererMonacoEditorUtilsLoader);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (loader) {
  const { getSharedMonacoState } = loader;

  // -- Mono face: read the app token instead of Monaco's built-in default --
  // Monaco ships its own per-platform stack (Consolas on Windows, Menlo on
  // macOS) and applies it whenever fontFamily is absent, so an unset option is
  // NOT a no-op - it silently opts the editor out of the app's typography.
  // Resolving the token here keeps the artifact/IDE editors on the same face
  // as every other code surface, and lets the typography preference reach them
  // (that preference only remaps --font-family-* custom properties).
  //
  // Returns '' when the token cannot be resolved - the normal result under
  // JSDOM, where no stylesheet is attached. Callers must OMIT the key on ''
  // rather than passing it through: Monaco treats an empty string as a real
  // family and falls back to the UA serif, which is worse than its default.
  function resolveMonacoFontFamily(doc) {
    const target = doc || (typeof document !== 'undefined' ? document : null);
    const root = target?.documentElement || null;
    const view = target?.defaultView || (typeof window !== 'undefined' ? window : null);
    if (!root || typeof view?.getComputedStyle !== 'function') {
      return '';
    }
    try {
      const value = view.getComputedStyle(root).getPropertyValue('--font-family-mono');
      return String(value || '').trim();
    } catch (_error) {
      // getComputedStyle throws on a detached document during teardown.
      return '';
    }
  }

  // -- Code font size: one Text size axis for every code surface --
  // The code role is 13px at Text size Default (--font-size-code). An explicit
  // editor font size (Settings > Editor, px > 0) wins everywhere - main editor,
  // both diff sides, artifact editors, and the PTY terminal; 0 means "Match
  // text size" and follows --font-scale. The preference lives in shared state
  // so every consumer (and resolveCodeFontPx callers outside Monaco) agree.
  const CODE_FONT_BASE_PX = 13;
  const CODE_FONT_SIZE_EVENT = 'jenny:code-font-size';

  function resolveFontScale(doc) {
    const target = doc || (typeof document !== 'undefined' ? document : null);
    const root = target?.documentElement || null;
    const view = target?.defaultView || (typeof window !== 'undefined' ? window : null);
    let raw;
    try {
      raw = root?.style?.getPropertyValue?.('--font-scale')
        || (typeof view?.getComputedStyle === 'function' ? view.getComputedStyle(root).getPropertyValue('--font-scale') : '');
    } catch (_error) {
      raw = '';
    }
    const scale = Number.parseFloat(String(raw || '').trim());
    return Number.isFinite(scale) && scale > 0 ? scale : 1;
  }

  function resolveCodeFontPx(doc, explicitPx) {
    const explicit = Number(explicitPx === undefined ? getSharedMonacoState().codeFontPx : explicitPx);
    if (Number.isFinite(explicit) && explicit > 0) {
      return explicit;
    }
    return Math.round(CODE_FONT_BASE_PX * resolveFontScale(doc));
  }

  function applyCodeFontSizeToConsumers(doc) {
    const fontSize = resolveCodeFontPx(doc);
    const consumers = getSharedMonacoState().fontConsumers;
    consumers?.forEach((editor) => {
      try {
        editor.updateOptions({ fontSize });
      } catch (_error) {
        // A disposed editor rejects updateOptions; its unregister prunes it.
      }
    });
    return fontSize;
  }

  // Records the editor font-size preference (0/'match' = follow Text size),
  // retunes registered editors when it changed, and tells non-Monaco code
  // surfaces (the terminal). New editors pick it up through
  // withMonacoFontFamily.
  function setCodeFontSizePreference(value, doc) {
    const px = Number(value);
    const shared = getSharedMonacoState();
    const next = Number.isFinite(px) && px > 0 ? px : 0;
    const changed = shared.codeFontPx !== next;
    shared.codeFontPx = next;
    // A changed preference reaches every registered editor (artifact editors
    // included), not only the caller's own.
    const fontSize = changed ? applyCodeFontSizeToConsumers(doc) : resolveCodeFontPx(doc);
    const target = doc || (typeof document !== 'undefined' ? document : null);
    const EventCtor = target?.defaultView?.CustomEvent || (typeof CustomEvent === 'function' ? CustomEvent : null);
    if (target && typeof target.dispatchEvent === 'function' && EventCtor) {
      target.dispatchEvent(new EventCtor(CODE_FONT_SIZE_EVENT, { detail: { fontSize } }));
    }
    return fontSize;
  }

  // Spreads fontFamily onto an options object only when the token resolves, so
  // the '' case leaves Monaco's own default in place untouched. fontSize always
  // comes from the shared code-size resolution.
  function withMonacoFontFamily(options, doc) {
    const base = options && typeof options === 'object' ? options : {};
    const fontFamily = resolveMonacoFontFamily(doc);
    const sized = { ...base, fontSize: resolveCodeFontPx(doc) };
    return fontFamily ? { ...sized, fontFamily } : sized;
  }

  function applyMonacoFontFamily(editor, fontFamily) {
    if (!editor || typeof editor.updateOptions !== 'function' || !fontFamily) {
      return;
    }
    try {
      editor.updateOptions({ fontFamily });
    } catch (_error) {
      // A disposed editor rejects updateOptions; the consumer set prunes below.
    }
  }

  // One observer for the whole renderer, latched in shared state. The
  // typography preset is applied by appearanceUtils.applyAppearanceToDocument,
  // which has six call sites (lifecycle, app, theme-bootstrap, uninstall
  // assistant); watching the attribute it writes covers all of them without
  // wiring any. Note the remeasureFonts() call - Monaco caches character-width
  // metrics per font, so updateOptions alone leaves the caret and column
  // positions measured against the OLD face.
  function ensureTypographyObserver(doc) {
    const sharedState = getSharedMonacoState();
    if (sharedState.typographyObserverInstalled) {
      return;
    }
    const target = doc || (typeof document !== 'undefined' ? document : null);
    const root = target?.documentElement || null;
    const view = target?.defaultView || (typeof window !== 'undefined' ? window : null);
    const ObserverCtor = view?.MutationObserver || null;
    if (!root || typeof ObserverCtor !== 'function') {
      return;
    }
    const observer = new ObserverCtor((records) => {
      // Text size (data-font-scale) retunes the code size; the typography
      // preset (data-typography) retunes the face. Each touches only its option.
      const changed = new Set((records || []).map((record) => record.attributeName));
      if (changed.has('data-font-scale')) {
        applyCodeFontSizeToConsumers(target);
      }
      const fontFamily = changed.has('data-typography') ? resolveMonacoFontFamily(target) : '';
      const consumers = sharedState.fontConsumers;
      if (fontFamily && consumers?.size) {
        consumers.forEach((editor) => applyMonacoFontFamily(editor, fontFamily));
      }
      if (fontFamily) reapplyIdeFontFamily(sharedState, fontFamily);
      try {
        view.monaco?.editor?.remeasureFonts?.();
      } catch (_error) {
        // Monaco may be mid-teardown; the next create picks the face up anyway.
      }
    });
    observer.observe(root, { attributes: true, attributeFilter: ['data-typography', 'data-font-scale'] });
    sharedState.typographyObserverInstalled = true;
  }

  // A custom IDE font family outranks the token the pass above just applied (row 82 E1).
  function reapplyIdeFontFamily(sharedState, tokenFamily) {
    const binding = sharedState.ideFontFamilyResolver;
    if (!binding) return;
    try {
      const custom = String(binding.resolve() || '').trim();
      if (custom && custom !== tokenFamily) binding.apply(custom);
    } catch (_error) {
      // A torn-down IDE host; its next applyEditorPrefs registers again.
    }
  }

  // The IDE editor prefs register how to resolve and apply the IDE font family so a
  // typography change never replaces a custom family with the token; null clears it.
  function setIdeFontFamilyResolver(binding) {
    const valid = binding && typeof binding.resolve === 'function' && typeof binding.apply === 'function';
    getSharedMonacoState().ideFontFamilyResolver = valid ? binding : null;
  }

  // Registers a live editor so the typography observer can retune it. ALWAYS
  // call the returned unregister on dispose - a retained handle would have
  // updateOptions called on a torn-down editor.
  function registerMonacoFontConsumer(editor, doc) {
    if (!editor || typeof editor.updateOptions !== 'function') {
      return () => {};
    }
    const sharedState = getSharedMonacoState();
    if (!sharedState.fontConsumers) {
      sharedState.fontConsumers = new Set();
    }
    sharedState.fontConsumers.add(editor);
    ensureTypographyObserver(doc);
    return function unregisterMonacoFontConsumer() {
      sharedState.fontConsumers?.delete(editor);
    };
  }

  // Bundles the font opt-in + consumer bookkeeping for a host that owns several
  // editors (the IDE host runs a main editor plus both sides of a diff editor).
  // Callers get a null-object when this module is stubbed, so the host needs no
  // per-call guards. ALWAYS release() on dispose - a retained handle would have
  // updateOptions called on a torn-down editor.
  function createIdeFontBinding() {
    const handles = [];
    return {
      withFont: (options, doc) => withMonacoFontFamily(options, doc),
      register(editor, doc) {
        handles.push(registerMonacoFontConsumer(editor, doc));
      },
      release() {
        handles.splice(0).forEach((unregister) => unregister?.());
      },
    };
  }

  return {
    resolveMonacoFontFamily,
    resolveCodeFontPx,
    setCodeFontSizePreference,
    CODE_FONT_SIZE_EVENT,
    withMonacoFontFamily,
    registerMonacoFontConsumer,
    setIdeFontFamilyResolver,
    createIdeFontBinding,
  };
});
