/* renderer/shell/renderer-settings-composer-measure.js - Composer input-height + model-select width measurement, extracted from renderer-settings-utils.js. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSettingsComposerMeasure = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function createComposerMeasure(deps) {
    const {
      state,
      composerLayoutRuntime,
      chatInput,
      updateComposerSafeOffset,
    } = deps || {};

    let frameQueued = false;
    // The render pipeline asks after every render. Measuring sets the box to 0 px and reads scrollHeight,
    // which lays out the whole document: about 140 ms a render on a 2,000-row turn (live gate 2026-12-12,
    // row 239). Its answer depends only on the draft, the box's width and the text size and typeface, so a
    // render that changed none of them keeps the last height. The width comes from a ResizeObserver, never from
    // a layout read; the text size and typeface from the appearance settings, so a text size change that leaves
    // the width alone still measures again.
    let observedWidth = null;
    let boxWidth = null;
    let measuredKey = null;
    let observer = null;
    let resizeTimer = null;
    if (chatInput && typeof ResizeObserver === 'function') {
      observer = new ResizeObserver((entries) => {
        const entry = entries && entries[entries.length - 1];
        if (!entry || !entry.contentRect) return;
        observedWidth = entry.contentRect.width;
        // The whole box, scrollbar included: a measure can show or hide the scrollbar, and must not set off the next one.
        const nextBoxWidth = entry.borderBoxSize?.[0]?.inlineSize ?? observedWidth;
        const changed = boxWidth !== null && boxWidth !== nextBoxWidth;
        boxWidth = nextBoxWidth;
        if (!changed || !(observedWidth > 0)) return;
        // No render need follow a new width, and a height taken while the box was narrower stays tall. Once, after a drag ends.
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => syncComposerInputHeight({ ifChanged: true }), 120);
      });
      observer.observe(chatInput);
    }
    const textStyleKey = () => {
      const appearance = state?.ui?.appearance || {};
      return `${appearance.fontScaleId ?? ''}|${appearance.typographyId ?? ''}`;
    };

    // The predicted height when text prediction is on and can answer, else null.
    function predictedInputHeight() {
      if (!chatInput.value) return null; // nothing to predict; skip the style read
      const _pretextUtils = typeof rendererPretextUtils !== 'undefined' ? rendererPretextUtils : null;
      if (!_pretextUtils || !_pretextUtils.isEnabled(state)) return null;
      const pretextFont = _pretextUtils.resolveFontString(chatInput);
      const pretextWidth = chatInput.clientWidth;
      if (!pretextFont || !(pretextWidth > 0)) return null;
      const predicted = _pretextUtils.predictTextHeight(
        'composer', chatInput.value, pretextFont, pretextWidth, 15 * 1.55,
        { whiteSpace: 'pre-wrap' }
      );
      return predicted ? Math.ceil(predicted.height) : null;
    }

    function syncComposerInputHeight(options) {
      if (!chatInput) {
        return;
      }
      const key = observedWidth === null ? null : `${observedWidth}|${textStyleKey()}|${chatInput.value}`;
      if (options && options.ifChanged === true && key !== null && key === measuredKey) {
        return;
      }
      // Off screen there is no height to fit; showing a chat surface calls this again.
      if (!((globalThis.rendererChatSurfaceLiveUtils || {}).isChatSurfaceLive?.(state) ?? (state?.ui?.activeView === 'chat'))) {
        return;
      }
      // Just after Chat is shown, measure in the next frame instead: here the
      // read would force the whole view's style and layout inside the click.
      if (state.ui.composerMeasureAfterFrame && typeof requestAnimationFrame === 'function') {
        if (!frameQueued) {
          frameQueued = true;
          requestAnimationFrame(() => { frameQueued = false; state.ui.composerMeasureAfterFrame = false; syncComposerInputHeight(); });
        }
        return;
      }
      const minHeight = 28;
      const maxHeight = 144;
      // CSS can cap the dock below maxHeight, and text predictions can be low.
      // Let the browser decide when the rendered box needs a scrollbar.
      chatInput.style.overflowY = 'auto';
      let height = predictedInputHeight();
      if (height === null) {
        // Measure while collapsed so deleting text can shrink the composer.
        chatInput.style.height = '0px';
        height = chatInput.scrollHeight;
      }
      chatInput.style.height = `${Math.min(Math.max(height, minHeight), maxHeight)}px`;
      measuredKey = key;
      if (typeof updateComposerSafeOffset === 'function') {
        updateComposerSafeOffset({ force: true, syncViewport: true });
      }
    }

    function measureInlineTextWidth(element, text) {
      if (!element) return 0;
      const label = String(text || '').trim();
      if (!label) return 0;
      if (!composerLayoutRuntime.measureCanvas) {
        composerLayoutRuntime.measureCanvas = document.createElement('canvas');
        composerLayoutRuntime.measureContext = composerLayoutRuntime.measureCanvas.getContext('2d');
      }
      const context = composerLayoutRuntime.measureContext;
      if (!context) return label.length * 8;
      const computedStyle = window.getComputedStyle(element);
      const fontStyle = computedStyle.fontStyle || 'normal';
      const fontVariant = computedStyle.fontVariant || 'normal';
      const fontWeight = computedStyle.fontWeight || '400';
      const fontSize = computedStyle.fontSize || '13px';
      const fontFamily = computedStyle.fontFamily || 'sans-serif';
      context.font = `${fontStyle} ${fontVariant} ${fontWeight} ${fontSize} ${fontFamily}`;
      return context.measureText(label).width;
    }

    function dispose() {
      observer?.disconnect();
      observer = null;
      clearTimeout(resizeTimer);
    }

    return {
      syncComposerInputHeight,
      measureInlineTextWidth,
      dispose,
    };
  }

  return { createComposerMeasure };
});
