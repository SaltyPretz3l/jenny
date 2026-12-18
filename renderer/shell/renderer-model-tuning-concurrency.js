/* renderer/shell/renderer-model-tuning-concurrency.js
 * Tune drawer > Engine > Concurrency & KV memory rows (D3 A & D4 A):
 *   - Chats at once (1 | 2 | 4) -> perModel[key].slots
 *   - KV cache format (f16 | q8_0 | q4_0) -> perModel[key].kvCacheType
 *   - Allow custom memory (skip auto-cap) -> perModel[key].skipFitCap
 *   - Live plain-language plan line & "Context per chat" label sync
 *   - Disabled-not-hidden state with one-line reason when running on Ollama
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-model-tuning-rows'), require('../inventory/toggle-switch'));
    return;
  }
  root.rendererModelTuningConcurrency = factory(root.rendererModelTuningRows, root.inventoryToggleSwitch);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (rows, bundledToggle) {
  'use strict';

  var jt = (globalThis.jennyI18n && globalThis.jennyI18n.t)
    || globalThis.jennyI18nFallback
    || function (k, d, p) {
      return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) {
        return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m;
      }) : d;
    };

  var SLOT_OPTIONS = Object.freeze([1, 2, 4]);
  var KV_OPTIONS = Object.freeze(['f16', 'q8_0', 'q4_0']);
  var DEFAULT_KV = 'q8_0';

  function normalizeSlots(value) {
    var parsed = Number(value);
    return Number.isInteger(parsed) && parsed >= 1 && parsed <= 4 ? parsed : 1;
  }

  function normalizeKv(value) {
    var text = String(value || '').trim().toLowerCase();
    return KV_OPTIONS.indexOf(text) >= 0 ? text : DEFAULT_KV;
  }

  function seedDraft(draft, baseline, persisted) {
    draft.slots = normalizeSlots(persisted?.slots);
    draft.kvCacheType = normalizeKv(persisted?.kvCacheType);
    draft.skipFitCap = persisted?.skipFitCap === true;
    baseline.slots = draft.slots;
    baseline.kvCacheType = draft.kvCacheType;
    baseline.skipFitCap = draft.skipFitCap;
  }

  function dirtyFields(view, draft) {
    var dirty = [];
    if (!view || !draft || draft.engine !== 'llama-server') return dirty;
    var base = view.baseline || {};
    if (normalizeSlots(draft.slots) !== normalizeSlots(base.slots)) dirty.push('slots');
    if (normalizeKv(draft.kvCacheType) !== normalizeKv(base.kvCacheType)) dirty.push('kvCacheType');
    if (Boolean(draft.skipFitCap) !== Boolean(base.skipFitCap)) dirty.push('skipFitCap');
    return dirty;
  }

  function applyToPatch(entry, draft) {
    if (!entry || !draft || draft.engine !== 'llama-server') return;
    var slots = normalizeSlots(draft.slots);
    var kv = normalizeKv(draft.kvCacheType);
    if (slots > 1) entry.slots = slots;
    if (kv !== DEFAULT_KV) entry.kvCacheType = kv;
    if (draft.skipFitCap === true) entry.skipFitCap = true;
  }

  function returnedEntryMatches(entry, expected) {
    if (!entry || !expected) return false;
    return normalizeSlots(entry.slots) === normalizeSlots(expected.slots)
      && normalizeKv(entry.kvCacheType) === normalizeKv(expected.kvCacheType)
      && Boolean(entry.skipFitCap) === Boolean(expected.skipFitCap);
  }

  function formatTokens(tokens, formatContext) {
    var value = Number(tokens) || 0;
    if (!(value > 0)) return '';
    if (typeof formatContext === 'function') return formatContext(value);
    return Math.round(value / 1024) + 'K';
  }

  function resolvePerChatContext(host, view, serverStatus, activeState, activeModelId) {
    var raw = rows.readContextValue(host);
    var fromInput = Number(raw);
    if (Number.isFinite(fromInput) && fromInput > 0) return Math.round(fromInput);
    var saved = Number(activeState?.contextLengthByModel?.[activeModelId]);
    if (Number.isFinite(saved) && saved > 0) return Math.round(saved);
    var active = view?.serving ? Number(serverStatus?.contextSize) : 0;
    if (Number.isFinite(active) && active > 0) return Math.round(active);
    return 0;
  }

  function planSummaryState(ctx) {
    var draft = ctx && ctx.draft;
    if (!draft) return { text: '', tone: '' };
    if (draft.engine !== 'llama-server') {
      return {
        text: jt('models.library.tuning.concurrency.ollamaSkipFitNote', 'Only llama-server uses Jenny\'s GPU memory cap.'),
        tone: 'muted',
      };
    }
    var slots = normalizeSlots(draft.slots);
    var kv = normalizeKv(draft.kvCacheType);
    var perChat = Number(ctx.perChatContext) || 0;
    var fmt = function (n) { return formatTokens(n, ctx.formatContextLength); };
    var parts = [];
    if (perChat > 0) {
      var total = perChat * slots;
      parts.push(slots > 1
        ? jt('models.library.tuning.concurrency.planMulti', 'Plan: {slots} chats × {perChat} = {total} total ({kv} KV).', {
          slots: slots, perChat: fmt(perChat), total: fmt(total), kv: kv,
        })
        : jt('models.library.tuning.concurrency.planSingle', 'Plan: 1 chat × {perChat} ({kv} KV).', {
          perChat: fmt(perChat), kv: kv,
        }));
      var fitted = ctx.view?.serving ? (Number(ctx.serverStatus?.fittedContextSize) || 0) : 0;
      if (fitted > 0 && total > fitted) {
        if (draft.skipFitCap) {
          parts.push(jt('models.library.tuning.concurrency.exceedsFitWarn', 'Exceeds last GPU-only fit ({fitted}); may spill layers to RAM.', {
            fitted: fmt(fitted),
          }));
          return { text: parts.join(' '), tone: 'warn' };
        }
        parts.push(jt('models.library.tuning.concurrency.autoFitCapNote', 'Auto-fit caps total at {fitted} ({perSlot}/chat) to keep every layer on GPU.', {
          fitted: fmt(fitted), perSlot: fmt(Math.floor(fitted / slots)),
        }));
        return { text: parts.join(' '), tone: '' };
      }
      if (fitted > 0) {
        parts.push(jt('models.library.tuning.concurrency.withinFitNote', 'Fits within last GPU-only fit ({fitted}).', {
          fitted: fmt(fitted),
        }));
        return { text: parts.join(' '), tone: '' };
      }
    }
    if (draft.skipFitCap) {
      parts.push(jt('models.library.tuning.concurrency.customCapOffWarn', 'Auto-cap is off; llama-server will request the full configured size.'));
      return { text: parts.join(' '), tone: 'warn' };
    }
    return { text: parts.join(' '), tone: '' };
  }

  function buildRowsHtml(ctx) {
    var draft = ctx && ctx.draft;
    var escapeHtml = ctx && ctx.escapeHtml;
    if (!draft || !ctx.segmentedControl || !ctx.toggleSwitch || typeof escapeHtml !== 'function') return '';
    var llamaServer = draft.engine === 'llama-server';
    var disabled = Boolean(ctx.pending) || !llamaServer;
    var slots = normalizeSlots(draft.slots);
    var kv = normalizeKv(draft.kvCacheType);
    var row = function (o) { return rows.rowHtml(Object.assign({ escapeHtml: escapeHtml }, o)); };
    var skipLabel = jt('models.library.tuning.concurrency.skipFitCapLabel', 'Allow custom memory (skip auto-cap)');
    var plan = planSummaryState(ctx);
    return row({
      key: 'slots',
      label: jt('models.library.tuning.concurrency.slotsLabel', 'Chats at once'),
      desc: jt('models.library.tuning.concurrency.slotsDesc', 'How many chats can stream on this model at the same time.'),
      tip: jt('models.library.tuning.concurrency.slotsTip', 'Passes -np to llama-server and scales total context to Chats at once × Context per chat.'),
      note: llamaServer ? '' : jt('models.library.tuning.concurrency.ollamaSlotsNote', 'Only llama-server supports per-model concurrency slots.'),
      controlHtml: ctx.segmentedControl({
        id: 'modelTuningSlots',
        ariaLabel: jt('models.library.tuning.concurrency.slotsLabel', 'Chats at once'),
        value: String(slots),
        options: SLOT_OPTIONS.map(function (n) { return { value: String(n), label: String(n) }; }),
        disabled: disabled,
        dataset: { 'model-tuning-field': 'slots' },
      }),
    })
      + row({
        key: 'kvCacheType',
        label: jt('models.library.tuning.concurrency.kvLabel', 'KV cache format'),
        desc: jt('models.library.tuning.concurrency.kvDesc', 'Smaller formats fit more context in GPU memory. q8_0 is the default.'),
        tip: jt('models.library.tuning.concurrency.kvTip', 'Quantization format for the key/value context cache (-ctk / -ctv). q8_0 halves f16 with negligible quality loss; q4_0 fits even more context.'),
        note: llamaServer ? '' : jt('models.library.tuning.concurrency.ollamaKvNote', 'Only llama-server configures KV cache format per model.'),
        controlHtml: ctx.segmentedControl({
          id: 'modelTuningKvCacheType',
          ariaLabel: jt('models.library.tuning.concurrency.kvLabel', 'KV cache format'),
          value: kv,
          options: KV_OPTIONS.map(function (value) { return { value: value, label: value }; }),
          disabled: disabled,
          dataset: { 'model-tuning-field': 'kvCacheType' },
        }),
      })
      + row({
        key: 'skipFitCap',
        label: skipLabel,
        labelId: 'modelTuningLabelSkipFitCap',
        desc: jt('models.library.tuning.concurrency.skipFitCapDesc', 'Keep your exact context × chats size even if it exceeds GPU-only fit.'),
        tip: jt('models.library.tuning.concurrency.skipFitCapTip', 'By default Jenny shrinks total context so every model layer stays on your GPU. Turn this on to request the full size explicitly (for example, 2 × 256K).'),
        note: plan.text,
        controlHtml: ctx.toggleSwitch({
          id: 'modelTuningSkipFitCap',
          label: skipLabel,
          bare: true,
          labelledBy: 'modelTuningLabelSkipFitCap',
          checked: Boolean(draft.skipFitCap),
          disabled: disabled,
        }),
      });
  }

  function setSegmentedDisabled(group, disabled) {
    if (!group) return;
    group.classList?.toggle?.('inv-segmented--disabled', disabled);
    group.querySelectorAll?.('[role="radio"]').forEach(function (btn) {
      btn.disabled = disabled;
      if (disabled) btn.setAttribute?.('aria-disabled', 'true');
      else btn.removeAttribute?.('aria-disabled');
    });
  }

  function setNote(row, text, tone) {
    var note = row && row.querySelector && row.querySelector('[data-model-tuning-note]');
    if (!note) return;
    note.textContent = text || '';
    if (tone) note.dataset.tone = tone;
    else delete note.dataset.tone;
  }

  function paint(host, view, draft, extra) {
    if (!host || !draft) return;
    var llamaServer = draft.engine === 'llama-server';
    var pending = Boolean(extra && extra.pending);
    var disabled = pending || !llamaServer;
    setSegmentedDisabled(host.querySelector('[data-inv-segmented="modelTuningSlots"]'), disabled);
    setSegmentedDisabled(host.querySelector('[data-inv-segmented="modelTuningKvCacheType"]'), disabled);
    var toggle = host.querySelector('[data-inv-toggle="modelTuningSkipFitCap"]');
    if (toggle) (bundledToggle || globalThis.inventoryToggleSwitch)?.setDisabled?.(toggle, disabled);
    setNote(
      host.querySelector('[data-model-tuning-row="slots"]'),
      llamaServer ? '' : jt('models.library.tuning.concurrency.ollamaSlotsNote', 'Only llama-server supports per-model concurrency slots.'),
      llamaServer ? '' : 'muted'
    );
    setNote(
      host.querySelector('[data-model-tuning-row="kvCacheType"]'),
      llamaServer ? '' : jt('models.library.tuning.concurrency.ollamaKvNote', 'Only llama-server configures KV cache format per model.'),
      llamaServer ? '' : 'muted'
    );
    var perChat = resolvePerChatContext(host, view, extra?.serverStatus, extra?.activeState, extra?.activeModelId);
    var plan = planSummaryState({
      view: view, draft: draft, serverStatus: extra?.serverStatus,
      perChatContext: perChat, formatContextLength: extra?.formatContextLength,
    });
    setNote(host.querySelector('[data-model-tuning-row="skipFitCap"]'), plan.text, plan.tone);
    // D3 A: relabel Context window -> Context per chat when slots > 1 on llama-server.
    var ctxLabel = host.querySelector('[data-model-tuning-row="contextLength"] .model-tuning-row-label');
    if (ctxLabel) {
      ctxLabel.textContent = llamaServer && normalizeSlots(draft.slots) > 1
        ? jt('models.tuning.contextPerChatLabel', 'Context per chat')
        : jt('models.tuning.contextWindowLabel', 'Context window');
    }
  }

  function servedContextNote(view, serverStatus, formatContext) {
    if (!view || !view.serving || !serverStatus) return '';
    var served = Number(serverStatus.servedContextSize) || 0;
    var slots = Number(serverStatus.slots) > 1 ? Number(serverStatus.slots) : 1;
    var perSlot = Number(serverStatus.servedPerSlotContextSize) || (slots > 1 ? Math.floor(served / slots) : served);
    var requested = Number(serverStatus.contextSize) || 0;
    if (!(perSlot > 0 && requested > perSlot)) return '';
    var format = typeof formatContext === 'function' ? formatContext : String;
    if (slots > 1) {
      return jt('models.tuning.servedContextNoteMulti',
        'llama-server runs {perSlot}/chat ({total} total across {slots} chats) so every layer fits on the GPU.',
        { perSlot: format(perSlot), total: format(served), slots: slots });
    }
    return jt('models.tuning.servedContextNote',
      'llama-server runs {served} so every layer fits on the GPU.', { served: format(served) });
  }

  return {
    SLOT_OPTIONS: SLOT_OPTIONS,
    KV_OPTIONS: KV_OPTIONS,
    normalizeSlots: normalizeSlots,
    normalizeKv: normalizeKv,
    seedDraft: seedDraft,
    dirtyFields: dirtyFields,
    applyToPatch: applyToPatch,
    returnedEntryMatches: returnedEntryMatches,
    buildRowsHtml: buildRowsHtml,
    paint: paint,
    planSummaryState: planSummaryState,
    servedContextNote: servedContextNote,
  };
});
