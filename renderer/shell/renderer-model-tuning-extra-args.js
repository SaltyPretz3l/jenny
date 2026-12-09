// Tune drawer > Engine > "Extra arguments" (row 205 S5b): a model's own
// llama-server launch options, typed on one line like a command line. The Engine
// section renders the row hidden (engine utils); this module fills it. The text
// lives on the drawer's engine draft, so it counts as a change like any other
// row. Main decides what is allowed (llamaServer.extraArgs): this module only
// shows main's answer under the box, and on Apply asks main to confirm a changed
// list in its own dialog before the drawer saves it.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root, require('./renderer-model-tuning-engine-utils'), require('../inventory/text-field'), require('../inventory/toggle-switch'));
    return;
  }
  root.rendererModelTuningExtraArgs = factory(root, root.rendererModelTuningEngineUtils, root.inventoryTextField, root.inventoryToggleSwitch);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root, engineUtils, bundledTextField, bundledToggle) {
  'use strict';

  var jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  var CHECK_DELAY_MS = 250;
  var MAX_TEXT = 2000;
  // One drawer at a time: the latest mount owns the pending check, so an answer for
  // an earlier render, or another model, is never painted into this one.
  var mounted = null;
  var timer = null;

  // Why main refused the text, in the row's words.
  function refusalText(check) {
    var flag = String(check.flag || '');
    switch (check.reason) {
      case 'managed': return jt('models.library.tuning.extraArgs.managed', 'Jenny sets {flag} itself, so it cannot go here.', { flag: flag });
      case 'outside': return jt('models.library.tuning.extraArgs.outside', '{flag} downloads or writes a file, or opens the server to the network, so it cannot go here.', { flag: flag });
      case 'quote': return jt('models.library.tuning.extraArgs.quote', 'A quote is still open. Close it to apply.');
      case 'not_option': return jt('models.library.tuning.extraArgs.notOption', 'Start with an option, such as --lazy-mode on.');
      case 'too_many':
      case 'too_long': return jt('models.library.tuning.extraArgs.tooLong', 'Too long. Jenny takes up to 64 options and 2,000 characters.');
      default: return jt('models.library.tuning.extraArgs.invalid', 'Jenny cannot read these options.');
    }
  }

  // { text, tone } for the note under the box.
  function noteFor(draft) {
    var check = draft.extraArgsCheck;
    if (draft.engine !== 'llama-server') {
      return { text: jt('models.library.tuning.extraArgs.ollama', 'Only llama-server takes extra arguments. They are kept for when you switch back.'), tone: 'muted' };
    }
    if (check && check.ok === false) return { text: refusalText(check), invalid: true };
    if (check && check.ownsPlacement) {
      return { text: jt('models.library.tuning.extraArgs.placement', 'These options decide what goes on the graphics card, so Jenny\'s memory plan is off for this model.'), tone: 'warn' };
    }
    return { text: '' };
  }

  // True while main's last answer refused the text: Apply waits.
  function invalid(draft) {
    return Boolean(draft && draft.engine === 'llama-server' && draft.extraArgsCheck && draft.extraArgsCheck.ok === false);
  }

  function paint(host, view, draft) {
    var row = host?.querySelector?.('[data-model-tuning-row="extraArgs"]');
    if (!row || !draft) return;
    var llamaServer = draft.engine === 'llama-server';
    var input = row.querySelector('#modelTuningExtraArgs');
    if (input) input.disabled = !llamaServer || row.dataset.pending === 'true';
    var note = row.querySelector('[data-model-tuning-note]');
    var state = noteFor(draft);
    if (note) {
      note.textContent = state.text;
      note.dataset.invalid = state.invalid ? 'true' : 'false';
      if (state.tone) note.dataset.tone = state.tone; else delete note.dataset.tone;
    }
    // Typed drafting options own the multi-token switch: it is greyed with the reason.
    var owned = llamaServer && Boolean(draft.extraArgsCheck && draft.extraArgsCheck.ok && draft.extraArgsCheck.ownsDrafting);
    var mtp = host.querySelector('[data-inv-toggle="modelTuningMtp"]');
    var mtpNote = host.querySelector('[data-model-tuning-row="mtp"] [data-model-tuning-note]');
    if (mtp && (owned || row.dataset.ownsDrafting === 'true')) {
      var off = owned || row.dataset.pending === 'true' || !view?.eligible;
      (bundledToggle || root.inventoryToggleSwitch).setDisabled(mtp, off);
      if (mtpNote) mtpNote.textContent = owned ? jt('models.library.tuning.extraArgs.ownsDrafting', 'Set by Extra arguments below.') : engineUtils.engineNote(view);
    }
    row.dataset.ownsDrafting = owned ? 'true' : 'false';
    // The footer says why Apply waits; it never replaces another message.
    var status = host.querySelector('.model-tuning-drawer-status');
    var fix = jt('models.library.tuning.extraArgs.fix', 'Fix Extra arguments to apply.');
    var blocked = invalid(draft);
    if (status && blocked && !status.textContent) status.textContent = fix;
    else if (status && !blocked && status.textContent === fix) status.textContent = '';
  }

  function ask(windowRef, payload) {
    var bridge = windowRef?.jennyShell?.llamaServer;
    if (typeof bridge?.extraArgs !== 'function') return Promise.resolve(null);
    return Promise.resolve().then(function () { return bridge.extraArgs(payload); }).catch(function () { return null; });
  }

  // Main's answer for the current text, painted when it is still the current text.
  function check(o) {
    var draft = o.draft;
    var text = String(draft.extraArgs || '');
    if (!text.trim()) { draft.extraArgsCheck = null; return Promise.resolve(); }
    return ask(o.windowRef, { modelTag: o.tag, text: text }).then(function (result) {
      if (mounted !== o || draft.extraArgs !== text || !result) return;
      draft.extraArgsCheck = result;
      paint(o.host, o.view, draft);
      if (typeof o.onChange === 'function') o.onChange();
    });
  }

  // Fills the hidden row and wires its box. o: { windowRef, tag, view, draft, pending, onChange }.
  function mount(host, options) {
    var o = Object.assign({ host: host }, options);
    if (timer) { mounted.windowRef.clearTimeout(timer); timer = null; }
    mounted = o;
    var row = host?.querySelector?.('[data-model-tuning-row="extraArgs"]');
    var textField = bundledTextField || root.inventoryTextField;
    var draft = o.draft;
    if (!row || !draft || typeof textField !== 'function' || typeof o.windowRef?.jennyShell?.llamaServer?.extraArgs !== 'function') return;
    var label = jt('models.library.tuning.extraArgs.label', 'Extra arguments');
    var control = row.querySelector('.model-tuning-row-control');
    if (control) {
      control.innerHTML = textField({
        id: 'modelTuningExtraArgs', value: draft.extraArgs || '', ariaLabel: label, spellcheck: false, maxLength: MAX_TEXT,
        placeholder: jt('models.library.tuning.extraArgs.placeholder', '--load-mode mmap --lazy-mode on'), className: 'model-tuning-extra-args',
      });
    }
    row.dataset.pending = o.pending ? 'true' : 'false';
    row.hidden = false;
    var input = row.querySelector('#modelTuningExtraArgs');
    // On the box itself, so the draft is current before the drawer's own input handler counts changes.
    input?.addEventListener('input', function () {
      draft.extraArgs = String(input.value || '');
      draft.extraArgsCheck = null;
      paint(host, o.view, draft);
      if (timer) o.windowRef.clearTimeout(timer);
      timer = o.windowRef.setTimeout(function () { timer = null; void check(o); }, CHECK_DELAY_MS);
    });
    paint(host, o.view, draft);
    if (!draft.extraArgsCheck) void check(o);
  }

  // Before the drawer saves a changed list: main shows the exact arguments and
  // the user accepts or cancels. True means the draft now carries the list to send.
  function confirm(windowRef, tag, host, view, draft) {
    return ask(windowRef, { modelTag: tag, text: String(draft.extraArgs || ''), confirm: true }).then(function (result) {
      if (!result) return false;
      draft.extraArgsCheck = result;
      paint(host, view, draft);
      if (result.ok !== true || result.confirmed !== true || !Array.isArray(result.args)) return false;
      draft.extraArgsList = result.args;
      return true;
    });
  }

  return {
    confirm: confirm,
    invalid: invalid,
    mount: mount,
    paint: paint,
  };
});
