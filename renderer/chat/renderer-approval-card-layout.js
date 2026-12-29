/* renderer/chat/renderer-approval-card-layout.js -- the one layout every permission card shares
 * (row 206 C12, D5 A): the app's own question as the title, Jenny's stated reason on its own line
 * marked as hers, the facts on one quiet line, and "Why Jenny asks" for the stock reasons.
 *
 * The folding rule is a security rule: a reason is folded only when it is, character for character,
 * one of the stock defaults the tool policy writes (sidecar/ai/tools/policy.py, prefixed by
 * sidecar/ai/routing/tool_execution.py), or the one sentence a hosted Jenny gives for a file change
 * (sidecar/ai/routing/route_policy_runtime.py). Every other reason -- a risk the app found, a rule of the
 * owner's, a cap, a string this module has never seen -- stays in full view on the card. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererApprovalCardLayout = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  // The inventory's button: a startup script, loaded before this lazy module.
  const actionButton = globalThis.inventoryActionButton || (typeof require === 'function' ? require('../inventory/action-button') : null);

  // The sidecar's own wording, matched and never shown: not text of the interface. The name ending
  // in _MATCHERS is what keeps these strings out of the i18n ledger.
  const STOCK_REASON_MATCHERS = Object.freeze({ prefix: 'Tool policy requires approval: ', builtinDefault: 'built-in default for ',
    hostedFile: 'Hosted filesystem mutations require one-off approval.' });
  const STOCK_REASON_PREFIX = STOCK_REASON_MATCHERS.prefix;
  const BUILTIN_DEFAULT_PREFIX = STOCK_REASON_MATCHERS.builtinDefault;
  const STOCK_REASON_BODIES = Object.freeze({
    'side-effecting tool defaults to ask': 'side_effect',
    'no policy rule matched and no descriptor default; defaulting to ask': 'no_rule',
    'action not declared by tool; failing closed to ask': 'undeclared',
  });
  const ACTION_NAME = /^[A-Za-z0-9_-]+$/;

  /**
   * Which stock default a reason is, or '' for every other string. `built-in default for <name>`
   * counts only when <name> is this card's own tool, alone or with one of its actions.
   */
  function stockReasonKind(reason, toolName) {
    const text = typeof reason === 'string' ? reason : '';
    if (text === STOCK_REASON_MATCHERS.hostedFile) return 'hosted_file';
    if (!text.startsWith(STOCK_REASON_PREFIX)) return '';
    const body = text.slice(STOCK_REASON_PREFIX.length);
    if (Object.prototype.hasOwnProperty.call(STOCK_REASON_BODIES, body)) return STOCK_REASON_BODIES[body];
    const tool = typeof toolName === 'string' ? toolName : '';
    if (!tool || !body.startsWith(BUILTIN_DEFAULT_PREFIX)) return '';
    const name = body.slice(BUILTIN_DEFAULT_PREFIX.length);
    if (name === tool) return 'builtin';
    return name.startsWith(`${tool}:`) && ACTION_NAME.test(name.slice(tool.length + 1)) ? 'builtin' : '';
  }

  /** The plain sentence behind "Why Jenny asks". `askKind` is command, edit, write or tool. */
  function whySentence(stockKind, askKind) {
    switch (stockKind) {
      case 'builtin':
        if (askKind === 'command') return jt('approval.why.builtinCommand', 'Jenny asks before every command, unless you have allowed it.');
        if (askKind === 'edit' || askKind === 'write') return jt('approval.why.builtinFile', 'Jenny asks before she changes a file, unless you have allowed it.');
        return jt('approval.why.builtinTool', 'Jenny asks before she uses this tool, unless you have allowed it.');
      case 'hosted_file': return jt('approval.why.hostedFile', 'Each file change here needs its own approval.');
      case 'side_effect': return jt('approval.why.sideEffect', 'Jenny asks before a tool that can change something.');
      case 'no_rule': return jt('approval.why.noRule', 'No rule of yours covers this, so Jenny asks.');
      case 'undeclared': return jt('approval.why.undeclared', 'This tool did not say what it will do, so Jenny asks.');
      default: return '';
    }
  }

  /** The app's own question (D5 A). `ask` is { kind, fileName } from the exact fields; kind `schedule` is a scheduled-check card. */
  function approvalTitle(ask, displayToolName) {
    const kind = ask && ask.kind;
    const file = ask && ask.fileName;
    if (kind === 'command') return jt('approval.title.command', 'Run this command?');
    if (kind === 'edit') return file ? jt('approval.title.edit', 'Edit {file}?', { file }) : jt('approval.title.editUnnamed', 'Edit this file?');
    if (kind === 'write') return file ? jt('approval.title.write', 'Write {file}?', { file }) : jt('approval.title.writeUnnamed', 'Write this file?');
    if (kind === 'schedule') return jt('approval.title.schedule', 'Change scheduled checks?');
    return jt('approval.title.tool', 'Allow {tool}?', { tool: displayToolName });
  }

  // The dot is the pending tone the steps use; the count and arrows of several waiting cards are
  // written into this row by the dock.
  function headMarkup(title, tag, escapeHtml) {
    return `<div class="tool-approval-head"><span class="status-dot status-dot--pending tool-approval-dot" aria-hidden="true"></span>`
      + `<${tag} class="tool-approval-prompt">${escapeHtml(title)}</${tag}></div>`;
  }

  // Whose words these are: Jenny's claim about the call, never the app's.
  function jennyMarkup(purpose, escapeHtml) {
    return purpose
      ? `<p class="tool-approval-jenny" data-approval-intent="stated"><span class="tool-approval-intent-source">`
        + `${escapeHtml(jt('approval.block.jennyColon', 'Jenny:'))}</span> ${escapeHtml(purpose)}</p>`
      : '';
  }

  /**
   * The facts as one line, then the folded reason. `chips` is [{ field, label }]; `why` is the
   * sentence for a stock reason, or '' when there is nothing to fold. `explainRef` adds "Explain this" last
   * (row 289; renderer-approval-explain.js opens its answer).
   */
  function factsMarkup(chips, why, escapeHtml, explainRef) {
    const items = chips.map((chip) => `<li class="tool-approval-fact"`
      + ` data-approval-fact="${escapeHtml(chip.field)}">${escapeHtml(chip.label)}</li>`);
    if (why) {
      items.push(`<li class="tool-approval-fact" data-approval-fact="why">${actionButton({
        plain: true, className: 'tool-approval-why-btn', label: jt('approval.why.button', 'Why Jenny asks'), ariaExpanded: false, dataset: { 'approval-why': '' },
      })}</li>`);
    }
    if (explainRef) {
      items.push(`<li class="tool-approval-fact" data-approval-fact="explain">${actionButton({
        plain: true, className: 'tool-approval-why-btn', label: jt('approval.explain.link', 'Explain this'),
        title: jt('approval.explain.linkTitle', 'Ask Jenny what this does, what it affects and what happens if you allow it'),
        dataset: { 'approval-explain': explainRef },
      })}</li>`);
    }
    return (items.length ? `<ul class="tool-approval-facts">${items.join('')}</ul>` : '')
      + (why ? `<p class="tool-approval-why" data-approval-why-text hidden>${escapeHtml(why)}</p>` : '');
  }

  /** Opens or closes the sentence under a "Why Jenny asks" button. True when the click was one. */
  function toggleWhy(target) {
    const button = target && typeof target.closest === 'function' ? target.closest('[data-approval-why]') : null;
    const block = button ? button.closest('.tool-approval-block') : null;
    const sentence = block ? block.querySelector('[data-approval-why-text]') : null;
    if (!sentence) return false;
    const open = button.getAttribute('aria-expanded') !== 'true';
    button.setAttribute('aria-expanded', String(open));
    sentence.hidden = !open;
    return true;
  }

  return { STOCK_REASON_PREFIX, approvalTitle, factsMarkup, headMarkup, jennyMarkup, stockReasonKind, toggleWhy, whySentence };
});
