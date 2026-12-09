/* renderer/chat/renderer-api-provider-notice.js
 *
 * Row 78 first-use notice (variant N1): before the first message leaves for an
 * API-key provider, a dialog says what that provider receives; Send records the
 * acknowledgement per provider in settings (apiProviders.acknowledgeNotice) and
 * the dialog never shows for it again. The send boundary
 * (renderer-send-utils startPromptSend) asks here beside the Auto-run gate: a
 * plain `true` when nothing needs asking keeps the send synchronous, a Promise
 * only while the dialog is due.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererApiProviderNotice = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const MODEL_PREFIX = 'api-provider/';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t)
    || globalThis.jennyI18nFallback
    || function (key, fallback, params) {
      if (!params) return fallback;
      return String(fallback).replace(/\{(\w+)\}/g, (match, name) => (
        Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match
      ));
    };

  function instanceIdOf(modelId) {
    const text = String(modelId || '').trim();
    if (!text.startsWith(MODEL_PREFIX)) return '';
    const rest = text.slice(MODEL_PREFIX.length);
    const slash = rest.indexOf('/');
    return slash > 0 ? rest.slice(0, slash) : '';
  }

  function createApiProviderNotice(options = {}) {
    const getBridge = typeof options.getBridge === 'function'
      ? options.getBridge : () => globalThis.jennyShell?.apiProviders || null;
    const createDialog = typeof options.createDialog === 'function' ? options.createDialog : () => {
      const factory = globalThis.rendererIdeConfirmDialog?.createIdeConfirmDialog;
      const helpOverlayFactory = globalThis.inventoryHelpOverlay?.createHelpOverlay;
      if (typeof factory !== 'function' || typeof helpOverlayFactory !== 'function') return null;
      return factory({
        document: globalThis.document,
        actionButton: globalThis.inventoryActionButton,
        helpOverlayFactory,
        hostId: 'apiProviderNoticeOverlay',
      });
    };
    let instances = new Map();
    let loaded = null;
    let subscribed = false;
    let dialog = null;
    let inFlight = null;
    const listeners = new Set();

    function adopt(raw) {
      if (!raw || !Array.isArray(raw.instances)) return;
      instances = new Map(raw.instances.map((instance) => [instance.id, instance]));
      for (const listener of [...listeners]) {
        try { listener(); } catch (_error) { /* one listener never blocks the others */ }
      }
    }

    // Row 166 P2e: the credit estimate read by Usage, the ring's details and the low-credit line.
    function creditOf(instance) {
      const credit = instance && instance.credit;
      if (!credit || typeof credit !== 'object') return null;
      return { instanceId: instance.id, label: instance.label || instance.id, ...credit };
    }

    function getInstance(instanceId) {
      return instances.get(String(instanceId || '')) || null;
    }

    function creditForModel(modelId) {
      return creditOf(getInstance(instanceIdOf(modelId)));
    }

    // Every instance with a credit set, the lowest estimate first.
    function credits() {
      return [...instances.values()].map(creditOf).filter(Boolean)
        .sort((a, b) => Number(a.estimateUsd) - Number(b.estimateUsd));
    }

    function subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      void load();
      return () => { listeners.delete(listener); };
    }

    function load() {
      if (loaded) return loaded;
      const bridge = getBridge();
      if (!subscribed && typeof bridge?.onChanged === 'function') {
        subscribed = true;
        try { bridge.onChanged(adopt); } catch (_error) { /* a later getState still answers */ }
      }
      loaded = Promise.resolve(bridge?.getState?.()).then(adopt, () => { loaded = null; });
      return loaded;
    }

    async function ask(instanceId) {
      // An instance the state did not answer for (a failed read) still asks: the notice fails closed.
      const instance = instances.get(instanceId) || { id: instanceId, label: instanceId, noticeAcknowledgedAt: null };
      if (instance.noticeAcknowledgedAt) return true;
      dialog = dialog || createDialog();
      // Without the dialog the message stays here: the notice is the consent.
      if (!dialog) return false;
      const confirmed = await dialog.confirm({
        title: jt('apiProviders.notice.title', 'Send to {provider}?', { provider: instance.label }),
        message: jt('apiProviders.notice.body', '{provider} receives your messages, the files you attach and tool results while you use its models. Your key and chats stay on this device; Jenny asks once per provider.', { provider: instance.label }),
        confirmLabel: jt('apiProviders.notice.send', 'Send'),
        cancelLabel: jt('common.cancel', 'Cancel'),
      });
      if (confirmed !== true) return false;
      const result = await getBridge()?.acknowledgeNotice?.({ instanceId });
      if (result?.ok !== true) return false;
      instances.set(instanceId, { ...instance, noticeAcknowledgedAt: new Date().toISOString() });
      return true;
    }

    // `true` when the model is not a provider model or the provider was acknowledged.
    function confirmFirstSend(modelId) {
      const instanceId = instanceIdOf(modelId);
      if (!instanceId) return true;
      const known = instances.get(instanceId);
      if (known && known.noticeAcknowledgedAt) return true;
      if (inFlight) return inFlight.then(() => confirmFirstSend(modelId));
      inFlight = Promise.resolve(known ? null : load())
        .then(() => ask(instanceId))
        .catch(() => false)
        .finally(() => { inFlight = null; });
      return inFlight;
    }

    return { confirmFirstSend, load, getInstance, creditForModel, credits, subscribe };
  }

  /* Row 166 P2 (D6 A): the low-credit line above the composer. Once per local day per provider instance, when a
   * chat on one of its models opens or finishes a turn and the estimated credit left is under the warning level
   * the owner set, one warning notice says so, with an Open Console link. Nothing is written to the transcript.
   * The ring (renderer-shell-context-ring) asks on session switch and after each priced turn; the notice slot is
   * the composer status notice with its one optional action. */
  const CREDIT_STORAGE_PREFIX = 'jenny.apiCreditLowNotice.';
  const CREDIT_NOTICE_OWNER = 'credit:low';
  const CREDIT_ACTION_ID = 'credit-low-console';
  function formatUsd(value) {
    const amount = Number(value);
    return '$' + (Number.isFinite(amount) && amount > 0 ? amount : 0).toFixed(2);
  }

  function localDay(date) {
    const pad = (n) => String(n).padStart(2, '0');
    return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
  }

  function defaultStorage() {
    try { return globalThis.localStorage || null; } catch (_error) { return null; }
  }

  /* getCredit(modelId) -> the shared reader's creditForModel shape or null; setNotice(message, options) is the
   * composer's setComposerStatusNotice; openConsole() opens the Console billing page. */
  function createApiCreditNote(deps = {}) {
    const getCredit = typeof deps.getCredit === 'function' ? deps.getCredit : () => null;
    const setNotice = typeof deps.setNotice === 'function' ? deps.setNotice : () => {};
    const openConsole = typeof deps.openConsole === 'function' ? deps.openConsole : () => {};
    const storage = deps.storage === undefined ? defaultStorage() : deps.storage;
    const now = typeof deps.now === 'function' ? deps.now : () => new Date();
    // Where storage is unavailable the day is still remembered for this run.
    const shownInMemory = new Map();

    function shownDay(instanceId) {
      try {
        const stored = storage && typeof storage.getItem === 'function' ? storage.getItem(CREDIT_STORAGE_PREFIX + instanceId) : null;
        if (stored) return String(stored);
      } catch (_error) { /* fall through to the in-memory day */ }
      return shownInMemory.get(instanceId) || '';
    }

    function rememberDay(instanceId, day) {
      shownInMemory.set(instanceId, day);
      try {
        if (storage && typeof storage.setItem === 'function') storage.setItem(CREDIT_STORAGE_PREFIX + instanceId, day);
      } catch (_error) { /* the in-memory day still holds */ }
    }

    function maybeShow(sessionId, modelId) {
      if (!String(modelId || '').startsWith(MODEL_PREFIX)) return false;
      const credit = getCredit(modelId);
      if (!credit || credit.low !== true || !credit.instanceId) return false;
      const day = localDay(now());
      if (shownDay(credit.instanceId) === day) return false;
      const shown = setNotice(jt('chat.apiCredit.low', 'About {left} of {provider} credit left (estimate), under the {warn} you set.', {
        left: formatUsd(credit.estimateUsd),
        provider: credit.label || credit.instanceId,
        warn: formatUsd(credit.warnUsd),
      }), {
        owner: CREDIT_NOTICE_OWNER,
        tone: 'warning',
        sessionId: String(sessionId || '').trim(),
        action: { label: jt('chat.apiCredit.openConsole', 'Open Console'), actionId: CREDIT_ACTION_ID },
      });
      // Counted as today's line only once it was really shown (the slot can be held by a newer notice).
      if (shown === false) return false;
      rememberDay(credit.instanceId, day);
      return true;
    }

    function runAction(actionId) {
      if (actionId !== CREDIT_ACTION_ID) return false;
      openConsole();
      return true;
    }

    return { maybeShow, runAction };
  }

  let shared = null;
  const sharedNotice = () => (shared = shared || createApiProviderNotice());
  function confirmFirstSend(modelId) {
    return sharedNotice().confirmFirstSend(modelId);
  }

  // Warm the cache once the page is up, so an acknowledged provider answers synchronously.
  if (typeof globalThis.addEventListener === 'function' && globalThis.document) {
    globalThis.addEventListener('DOMContentLoaded', () => {
      void sharedNotice().load();
    }, { once: true });
  }

  return {
    confirmFirstSend,
    createApiProviderNotice,
    createApiCreditNote,
    CREDIT_ACTION_ID,
    instanceIdOf,
    load: () => sharedNotice().load(),
    getInstance: (instanceId) => sharedNotice().getInstance(instanceId),
    creditForModel: (modelId) => sharedNotice().creditForModel(modelId),
    credits: () => sharedNotice().credits(),
    subscribe: (listener) => sharedNotice().subscribe(listener),
  };
});
