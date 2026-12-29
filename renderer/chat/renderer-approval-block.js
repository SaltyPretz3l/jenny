(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererApprovalBlock = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  const DEFAULT_INLINE_PROMPT = jt('approval.block.requiredPrompt', 'Approval is required before this tool can continue.');
  // The card shows the exact command being approved; beyond this the Input
  // panel (auto-expanded while awaiting approval) carries the full payload.
  const COMMAND_PREVIEW_MAX_CHARS = 600;
  const POLICY_TEXT_MAX_CHARS = 120;
  // Above the backend sanitizer's own cap (512 chars + its '...' marker) so a
  // reason it already bounded is never clipped a second time mid-word.
  const REASON_TEXT_MAX_CHARS = 520;
  const PURPOSE_TEXT_MAX_CHARS = 240;
  const FACT_LABEL_MAX_CHARS = 160;
  // Four is what fits on one line at the narrowest chat width; beyond
  // that the row wraps into a list nobody reads.
  const MAX_FACTS = 4;
  const POLICY_FALLBACK = 'Review requested input';
  const POLICY_SCOPES = new Set([
    'Local command execution', 'Workspace files', 'Web and browser session',
    'Jenny work items', 'Jenny content', 'Local computer', 'Requested tool',
  ]);
  const POLICY_CONSEQUENCES = new Set([
    'May run a local command and change local state.',
    'May change data in this scope.', 'May read data in this scope.', POLICY_FALLBACK,
  ]);

  // Load-order guard: sibling modules (browser global, else require) must already be loaded.
  function needSibling(mod, key, name) {
    if (!mod || typeof mod[key] !== 'function') {
      throw new Error(`${name} must load before renderer/chat/renderer-approval-block.js`);
    }
    return mod;
  }
  const canRequire = typeof require === 'function';
  const { normalizeText, boundedText, quotedArgumentMarkup } = needSibling(globalThis.rendererApprovalText
    || (canRequire ? require('./renderer-approval-text') : null), 'boundedText', 'renderer-approval-text');
  const {
    RECEIPT_SUBJECT_MAX_CHARS,
    applyApprovalReceipt,
    approvalCardStateKey,
    approvalKeepsReceipt,
    deriveApprovalReceipt,
    formatParkedWhen,
    parkedNoteText,
    receiptDecision,
    renderResolvedReceipt,
    renderSpokenReceipt,
    resolveApprovalCardState,
  } = needSibling(globalThis.rendererApprovalReceipts
    || (canRequire ? require('./renderer-approval-receipts') : null), 'deriveApprovalReceipt', 'renderer-approval-receipts');
  const {
    BROWSER_TOOL,
    EXACT_APPROVAL_TOOLS,
    SESSION_MESSAGE_TOOL,
    SESSION_STOP_TOOL,
    SETTINGS_CHANGE_TOOL,
    SCHEDULE_CHANGE_TOOL,
    browserApprovalCopy,
    computerApprovalCopy,
    normalizeBrowserApproval,
    normalizeComputerApproval,
    normalizeExactApproval,
    normalizeRoundApproval,
    normalizeScheduleChangeApproval,
    normalizeSessionMessageApproval,
    normalizeSessionStopApproval,
    normalizeSettingsChangeApproval,
    renderBrowserApproval,
    renderExactApproval,
    renderExactUnavailable,
    renderRoundApproval,
    renderScheduleChangeApproval,
    renderSessionMessageApproval,
    renderSessionStopApproval,
    renderSettingsChangeApproval,
    scheduleChangeSubject,
    scheduleFacts,
    settingName,
    settingValueText,
    settingsChangeSubject,
  } = needSibling(globalThis.rendererApprovalBlockCards
    || (canRequire ? require('./renderer-approval-block-cards') : null), 'renderSettingsChangeApproval', 'renderer-approval-block-cards');

  // Row 206 C11 to C13: the card's one layout, its one box and the dock load with the Chat workbench
  // list. A card drawn before they arrive keeps its earlier layout, in the chat; the next render moves it.
  const cardLayoutModule = () => globalThis.rendererApprovalCardLayout || (canRequire ? require('./renderer-approval-card-layout') : null);
  const editDiffModule = () => globalThis.rendererApprovalEditDiff || (canRequire ? require('./renderer-approval-edit-diff') : null);
  const dockModule = () => globalThis.rendererApprovalDock || (canRequire ? require('./renderer-approval-dock') : null);

  const stringUtils = (function resolveStringUtils() {
    if (typeof globalThis !== 'undefined' && globalThis.stringUtils) {
      return globalThis.stringUtils;
    }
    if (typeof require === 'function') {
      try { return require('../../shared/string-utils'); } catch (_error) { /* not available */ }
    }
    return null;
  })();

  const fallbackEscapeHtml = (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const defaultEscapeHtml = stringUtils && typeof stringUtils.escapeHtml === 'function'
    ? stringUtils.escapeHtml
    : fallbackEscapeHtml;

  // Resolved per render: index.html may load the button primitive after this.
  function resolveActionButton() {
    if (typeof globalThis !== 'undefined' && typeof globalThis.inventoryActionButton === 'function') {
      return globalThis.inventoryActionButton;
    }
    if (typeof require === 'function') {
      try { return require('../inventory/action-button'); } catch (_error) { /* not available */ }
    }
    return null;
  }


  function resolveBackendStrings() {
    if (typeof globalThis !== 'undefined' && globalThis.jennyBackendStrings) {
      return globalThis.jennyBackendStrings;
    }
    if (typeof require === 'function') {
      try { return require('../shared/i18n-backend-strings'); } catch (_error) { /* not available */ }
    }
    return null;
  }

  function translatePolicyText(method, text) {
    const backendStrings = resolveBackendStrings();
    if (!backendStrings || typeof backendStrings[method] !== 'function') return text;
    try { return backendStrings[method](text); } catch (_error) { return text; }
  }

  // What the folded preview counts, in the tool's own terms.
  function commandUnitNoun(toolName) {
    switch (toolName) {
      case 'python_execute': return jt('approval.block.pythonLines', 'lines of Python');
      case 'run_command': case 'Bash': case 'run_temp_script': return jt('approval.block.shellLines', 'lines of shell');
      case 'move_file': return jt('approval.block.moves', 'moves');
      default: return jt('approval.block.lines', 'lines');
    }
  }

  // Facts are app-derived, but they still arrive through a caller, so treat
  // them as untrusted: drop malformed entries rather than rendering a blank.
  function normalizeFacts(value) {
    if (!Array.isArray(value)) return [];
    return value
      .map((fact) => (fact && typeof fact === 'object'
        ? { kind: boundedText(fact.kind, 32), label: boundedText(fact.label, FACT_LABEL_MAX_CHARS) }
        : { kind: '', label: '' }))
      .filter((fact) => fact.kind && fact.label)
      .slice(0, MAX_FACTS);
  }

  function normalizePolicyText(value, allowedValues) {
    if (typeof value !== 'string') return '';
    const normalized = Array.from(value.replace(/\s+/g, ' ').trim())
      .slice(0, POLICY_TEXT_MAX_CHARS).join('');
    return allowedValues.has(normalized) ? normalized : '';
  }

  // Row 103 (owner pick B, 2026-11-02): a command card names what "Always allow" saves -- the
  // program + subcommand with any arguments, or exactly this command -- from the backend's own
  // derivation (services/tools/command-prefix.js). A chained command is allowed once only.
  const RUN_COMMAND_TOOL = 'run_command';
  const CODE_SLOT = '\u0000';

  function normalizeCommandScope(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (value.kind === 'exact' || value.kind === 'none') return { kind: value.kind };
    const prefix = value.kind === 'prefix' ? boundedText(value.prefix, RECEIPT_SUBJECT_MAX_CHARS) : '';
    return prefix ? { kind: 'prefix', prefix } : null;
  }

  // A translated sentence whose {prefix} was filled with CODE_SLOT: escaped first, then the slot
  // becomes inline <code>.
  function withCodeSlot(text, codeText, escapeHtml) {
    return escapeHtml(text).split(CODE_SLOT).join(`<code>${escapeHtml(codeText)}</code>`);
  }

  function commandAlwaysAllowCopy(scope, escapeHtml) {
    if (scope.kind === 'prefix') {
      const slot = { prefix: CODE_SLOT };
      return {
        labelHtml: withCodeSlot(jt('approval.block.alwaysAllowCommandPrefix', 'Always allow {prefix}', slot), `${scope.prefix} …`, escapeHtml),
        title: jt('approval.block.alwaysAllowCommandPrefixTitle', 'Allow this command and stop asking for {prefix} with any arguments in this project', { prefix: scope.prefix }),
        ariaLabel: jt('approval.block.alwaysAllowCommandPrefixAriaLabel', 'Always allow {prefix} with any arguments in this project', { prefix: scope.prefix }),
        noteHtml: withCodeSlot(jt('approval.block.scopeNotePrefix', 'Covers {prefix} with any arguments, in this project. Other commands still ask.', slot), scope.prefix, escapeHtml),
      };
    }
    return {
      labelHtml: escapeHtml(jt('approval.block.alwaysAllowThisCommand', 'Always allow this command')),
      title: jt('approval.block.alwaysAllowCommandExactTitle', 'Allow this command and stop asking for exactly this command in this project'),
      ariaLabel: jt('approval.block.alwaysAllowCommandExactAriaLabel', 'Always allow exactly this command in this project'),
      noteHtml: escapeHtml(jt('approval.block.scopeNoteExact', 'Covers exactly this command, in this project. Other commands still ask.')),
    };
  }

  function scopeNoteMarkup(noteHtml) {
    return noteHtml ? `<p class="tool-approval-scope-note">${noteHtml}</p>` : '';
  }

  function renderApprovalBlock(options, deps) {
    const source = options || {};
    const dependencies = deps || {};
    const escapeHtml = typeof dependencies.escapeHtml === 'function'
      ? dependencies.escapeHtml
      : defaultEscapeHtml;

    const toolCallId = normalizeText(source.toolCallId);
    const approvalId = normalizeText(source.approvalId);
    const toolName = normalizeText(source.toolName);
    // A message to another chat is approved against its full body or not at all: a request whose
    // body did not arrive intact has no Allow button, so the stock clipped preview never stands in.
    const sendsMessage = toolName === SESSION_MESSAGE_TOOL;
    const sessionMessage = sendsMessage ? normalizeSessionMessageApproval(source.sessionMessageApproval) : null;
    // A caller that carries exact presentations passes the key even when the value is absent (a
    // rehydrated row): a command or write without one then has no Allow, like a message without its
    // body. A caller that never carries them (the legacy card) keeps the ordinary preview.
    const needsExact = EXACT_APPROVAL_TOOLS.has(toolName);
    const exactApproval = needsExact ? normalizeExactApproval(source.exactApproval) : null;
    const exactUnavailable = exactApproval && exactApproval.tooLarge ? 'too_large'
      : (needsExact && !exactApproval && Object.prototype.hasOwnProperty.call(source, 'exactApproval') ? 'missing' : '');
    // A settings change is approved against the app's own reading of it or not at all, and only on its
    // own card: its Allow is withheld unless the rows arrived intact, and it is never "always".
    const changesSettings = toolName === SETTINGS_CHANGE_TOOL;
    const settingsChange = changesSettings ? normalizeSettingsChangeApproval(source.settingsChangeApproval) : null;
    const settingsReady = Boolean(settingsChange && settingsChange.state === 'ready');
    // A scheduled-check change likewise (row 85): Allow once only on the app's own reading of it.
    const changesSchedule = toolName === SCHEDULE_CHANGE_TOOL;
    const scheduleChange = changesSchedule ? normalizeScheduleChangeApproval(source.scheduleChangeApproval) : null;
    const scheduleReady = Boolean(scheduleChange && scheduleChange.state === 'ready');
    // A browser ask is written from the app's reading of the page, and the model's words never stand in.
    const asksBrowser = toolName === BROWSER_TOOL;
    const browserApproval = asksBrowser ? normalizeBrowserApproval(source.browserApproval) : null;
    const browserCopy = browserApproval ? browserApprovalCopy(browserApproval) : null;
    // A computer ask is the same: the app's reading of the grant, one answer, never batched or remembered.
    const asksComputer = toolName === 'computer';
    const computerApproval = asksComputer ? normalizeComputerApproval(source.computerApproval) : null;
    const computerCopy = computerApproval ? computerApprovalCopy(computerApproval) : null;
    const ownCopy = browserCopy || computerCopy;
    const modelFree = asksBrowser || asksComputer;
    const ownCardOnly = changesSettings || changesSchedule || modelFree;
    const withholdsAllow = (sendsMessage && !sessionMessage) || Boolean(exactUnavailable) || (changesSettings && !settingsReady)
      || (changesSchedule && !scheduleReady) || (modelFree && !ownCopy);
    const displayToolName = normalizeText(source.displayToolName) || toolName || jt('approval.block.thisTool', 'this tool');
    const mode = source.mode === 'card' ? 'card' : 'inline';
    const prompt = ownCopy?.prompt || normalizeText(source.prompt)
      || (mode === 'inline' ? DEFAULT_INLINE_PROMPT : jt('approval.block.approvePrompt', 'Approve {tool}?', { tool: displayToolName }));

    const callIdAttr = escapeHtml(toolCallId);
    const approvalIdAttr = escapeHtml(approvalId);
    const approvalAttrMarkup = approvalId
      ? ` data-approval-id="${approvalIdAttr}"`
      : '';
    if (mode === 'inline' && source.variant === 'plan') {
      // No role/aria-live: the row stays permanently empty (the plan card owns
      // the approval announcement), and an empty live region announces nothing.
      return `<div class="approval-gap-row"`
        + ` data-tool-call-id="${callIdAttr}" data-call-id="${callIdAttr}"`
        + `${approvalAttrMarkup}`
        + ` data-approval-status="pending" data-approval-variant="plan"></div>`;
    }
    // The runtime no longer waits on this approval: a paused reply offers
    // Resume in place of the three buttons, and a withdrawn one folds to one
    // quiet receipt line.
    const cardState = source.cardState === 'paused' || source.cardState === 'inactive' || source.cardState === 'parked'
      ? source.cardState : 'live';
    // Row 166 D10: the same step's later edits, offered on a live card that can itself be allowed.
    const oneOffOnly = source.oneOffOnly === true || source.one_off_only === true;
    const round = cardState === 'live' && exactApproval && !exactUnavailable && !oneOffOnly
      ? normalizeRoundApproval(source.roundApproval, toolName) : null;
    const rowIdentity = ` data-tool-call-id="${callIdAttr}" data-call-id="${callIdAttr}"${approvalAttrMarkup}`;
    if (source.cardState === 'resolved') {
      const stopTarget = toolName === SESSION_STOP_TOOL ? normalizeSessionStopApproval(source.sessionStopApproval) : null;
      const settingsSubject = asksBrowser ? (browserCopy?.subject || '') : toolName === SETTINGS_CHANGE_TOOL
        ? settingsChangeSubject(normalizeSettingsChangeApproval(source.settingsChangeApproval), receiptDecision(source.decision))
        // A check change's receipt never quotes the model's input: without a reading it names the tool.
        : (toolName === SCHEDULE_CHANGE_TOOL
          ? scheduleChangeSubject(normalizeScheduleChangeApproval(source.scheduleChangeApproval)) || displayToolName : '');
      const subjectText = stopTarget && stopTarget.title
        ? jt('approval.block.sessionStopSubject', 'Stop {title}', { title: stopTarget.title }) : settingsSubject;
      const decisionAttr = ` data-approval-status="resolved" data-approval-decision="${receiptDecision(source.decision)}"`;
      // Row 192 D2 A: inline, the answer rides on the step's own row (renderApprovalNote) and this row
      // stays in place, visually empty, so nothing moves when the answer arrives; its live region still
      // speaks the receipt. A terminal_run step links to its terminal from its own row (row 178).
      return mode === 'inline'
        ? `<div class="approval-gap-row" role="status" aria-live="polite"${rowIdentity}${decisionAttr}>${renderSpokenReceipt(source, displayToolName, escapeHtml, subjectText)}</div>`
        : `<div class="tool-approval-block"${rowIdentity}${decisionAttr}>${renderResolvedReceipt(source, displayToolName, escapeHtml, subjectText)}</div>`;
    }
    if (cardState === 'inactive') {
      const receipt = `<p class="tool-approval-receipt">${escapeHtml(jt('approval.block.noLongerActive', 'Approval no longer active'))}</p>`;
      return mode === 'inline'
        ? `<div class="approval-gap-row" role="status" aria-live="polite"${rowIdentity} data-approval-status="inactive">${receipt}</div>`
        : `<div class="tool-approval-block"${rowIdentity} data-approval-status="inactive">${receipt}</div>`;
    }
    const promptTag = mode === 'inline' ? 'p' : 'div';
    const helperName = boundedText(source.helperName, 120); // row 257 Wave 4: a helper asked, not this chat's turn
    const editDiff = editDiffModule();
    const layout = editDiff ? cardLayoutModule() : null;
    const kickerLabel = cardState === 'paused'
      ? jt('approval.block.paused', 'Paused')
      : (cardState !== 'parked' ? jt('approval.block.needed', 'Approval needed')
        : helperName ? jt('approval.block.helper.waiting', 'Helper “{title}” is waiting for you', { title: helperName }) : jt('approval.block.waiting', 'Waiting for you'));
    // In the one layout the title is the question, so only a card that is not being waited on says its state.
    const kickerMarkup = mode === 'inline' && (!layout || cardState !== 'live')
      ? `<div class="tool-approval-kicker"><span class="tool-approval-kicker-dot" aria-hidden="true"></span>${escapeHtml(kickerLabel)}</div>`
      : '';
    // The headline says what will happen. A model-authored purpose wins it when
    // present -- only the model knows intent -- and the facts row below is the
    // check on that claim, since only the app can be trusted about effects.
    // A stated intent is attributed in the text itself, not only in a data
    // attribute: the reader must see that this sentence is Jenny's claim,
    // and a screen reader must hear it.
    const purpose = modelFree ? '' : boundedText(source.purpose, PURPOSE_TEXT_MAX_CHARS);
    const headline = purpose || prompt;
    const attributionMarkup = purpose
      ? `<span class="tool-approval-intent-source">${escapeHtml(jt('approval.block.jennySays', 'Jenny says'))}</span> ` : '';
    // Row 206 D5 A: the first line is the app's own question, never the model's words; Jenny's stated
    // reason is the second line, marked as hers. `ask` says what the exact fields are: a command, an edit, a write.
    const exactAsk = layout && exactApproval && !exactUnavailable ? editDiff.describeExactApproval(exactApproval, toolName) : null;
    const ask = changesSchedule ? { kind: 'schedule' } : exactAsk;
    const title = layout ? ownCopy?.prompt || layout.approvalTitle(ask, boundedText(displayToolName, 80)) : headline;
    const promptMarkup = layout
      ? layout.headMarkup(title, promptTag, escapeHtml) + layout.jennyMarkup(purpose, escapeHtml)
      : `<${promptTag} class="tool-approval-prompt" data-approval-intent="${purpose ? 'stated' : 'derived'}">`
        + `${attributionMarkup}${escapeHtml(headline)}</${promptTag}>`;
    // "Another chat" (session_stop), "App settings" (settings_change) and "Scheduled checks"
    // (schedule_change) are the backend's own scopes (shown via approval.scope.anotherChat /
    // approval.scope.appSettings / chat.approval.schedule.scope).
    const requestedScope = normalizeText(source.policyScope);
    const policyScope = requestedScope === 'Another chat' || requestedScope === 'App settings' || requestedScope === 'Scheduled checks'
      ? requestedScope : normalizePolicyText(source.policyScope, POLICY_SCOPES);
    const policyConsequence = normalizePolicyText(source.policyConsequence, POLICY_CONSEQUENCES);
    const localizedPolicyScope = policyScope === 'Scheduled checks' ? jt('chat.approval.schedule.scope', 'Scheduled checks')
      : translatePolicyText('approvalScope', policyScope);
    const localizedPolicyConsequence = translatePolicyText('approvalConsequence', policyConsequence);
    // Bounded like the policy strings above: this also renders from persisted
    // and replayed payloads, which never passed through the backend sanitizer.
    const reason = modelFree ? '' : boundedText(source.reason, REASON_TEXT_MAX_CHARS);
    // One of the four stock defaults, matched on the reason exactly as it arrived, folds under "Why
    // Jenny asks". Every other reason stays in full view; the policy's consequence joins the facts line.
    const why = layout && !modelFree ? layout.whySentence(layout.stockReasonKind(source.reason, toolName), ask ? ask.kind : 'tool') : '';
    const statedConsequence = (why ? '' : reason) || (layout ? '' : localizedPolicyConsequence);
    const consequence = modelFree ? (ownCopy?.consequence || '') : statedConsequence;
    const consequenceMarkup = consequence
      ? `<div class="tool-approval-consequence">${escapeHtml(consequence)}</div>`
      : '';
    // Neutral, uncoloured chips: identity, then the scope, then what the
    // payload itself declares. No severity tint -- a warning on every
    // side-effecting call teaches the reader to click through it.
    // In the one layout the title names the tool, so the tool is a fact only on a card whose title is the app's own reading.
    const chips = layout && !modelFree ? [] : [{ field: 'tool', label: asksComputer ? jt('approval.block.computer.tool', 'Computer') : displayToolName }];
    if (browserCopy) chips.push({ field: 'browser', label: browserCopy.fact });
    else if (computerCopy) for (const label of computerCopy.facts) chips.push({ field: 'computer', label });
    else if (policyScope && !modelFree) chips.push({ field: 'scope', label: localizedPolicyScope });
    const consequenceFact = !layout || modelFree || consequence ? ''
      : localizedPolicyConsequence || (policyScope || why ? '' : translatePolicyText('approvalConsequence', POLICY_FALLBACK));
    if (consequenceFact) chips.push({ field: 'consequence', label: consequenceFact });
    if (settingsReady) {
      const count = settingsChange.rows.length;
      chips.push({ field: 'settings', label: jtn('approval.block.settingsCount', count, { count }, '1 setting', '{count} settings') });
    }
    // A check change's facts are the app's reading of it; the input-derived facts never stand in.
    if (scheduleReady) {
      for (const label of scheduleFacts(scheduleChange)) chips.push({ field: 'schedule', label });
    }
    for (const fact of changesSchedule || modelFree ? [] : normalizeFacts(source.facts)) {
      chips.push({ field: fact.kind, label: fact.label });
    }
    if (sendsMessage) {
      chips.push({ field: 'send', label: jt('approval.block.sessionMessageFact', 'Sends a message to another chat') });
    }
    // Row 289: "Explain this", for a card that waits, can be allowed and shows the model's words. Only where the caller asks.
    const parkedId = normalizeText(source.parkedId);
    const explainRef = source.explainable === true && mode === 'inline' && (cardState === 'live' || cardState === 'parked')
      && !modelFree && !withholdsAllow && source.parkedAnswered !== true ? (cardState === 'parked' ? parkedId : approvalId) : '';
    const factsMarkup = layout ? layout.factsMarkup(chips, why, escapeHtml, explainRef) : `<ul class="tool-approval-facts">`
      + chips.map((chip) => `<li class="tool-approval-fact"`
        + ` data-approval-fact="${escapeHtml(chip.field)}">${escapeHtml(chip.label)}</li>`).join('')
      + `</ul>`;
    const policyMarkup = layout || consequence || policyScope || modelFree
      ? `${consequenceMarkup}${factsMarkup}`
      : `<div class="tool-approval-policy-fallback">${escapeHtml(translatePolicyText('approvalConsequence', POLICY_FALLBACK))}</div>${factsMarkup}`;
    // The exact command/argument being approved, verbatim (bounded): the
    // headline paraphrases, this quotes. Skipped when the caller has nothing
    // meaningful to show or the preview would only repeat the headline.
    const commandText = String(source.commandText == null ? '' : source.commandText).trim();
    let commandMarkup = '';
    if (asksBrowser) {
      commandMarkup = renderBrowserApproval(browserCopy, escapeHtml);
    } else if (asksComputer) {
      commandMarkup = computerCopy ? `<pre class="tool-approval-command"><code>${escapeHtml(computerCopy.path)}</code></pre>`
        : `<p class="tool-approval-message-note" data-approval-computer-unavailable>`
          + `${escapeHtml(jt('approval.block.computerUnavailable', "The details of this step can't be shown, so it can't be approved. Deny it."))}</p>`;
    } else if (toolName === SESSION_STOP_TOOL) {
      commandMarkup = renderSessionStopApproval(normalizeSessionStopApproval(source.sessionStopApproval), escapeHtml);
    } else if (changesSettings) {
      commandMarkup = renderSettingsChangeApproval(settingsChange, escapeHtml);
    } else if (changesSchedule) {
      commandMarkup = renderScheduleChangeApproval(scheduleChange, escapeHtml);
    } else if (sessionMessage) {
      commandMarkup = renderSessionMessageApproval(sessionMessage, escapeHtml);
    } else if (sendsMessage) {
      commandMarkup = `<p class="tool-approval-message-note" data-approval-session-message-unavailable>`
        + `${escapeHtml(jt('approval.block.sessionMessageUnavailable', "The full message can't be shown, so it can't be approved. Deny it."))}</p>`;
    } else if (exactUnavailable) { // a paused card has no Deny to point at; its request comes back with Resume
      commandMarkup = cardState === 'paused' ? '' : renderExactUnavailable(exactUnavailable, escapeHtml);
    } else if (exactApproval) {
      // Row 206 C13: one box with every exact field whole (a command, a before and after, a new file).
      commandMarkup = (layout ? editDiff.renderExactPayload(exactApproval, toolName, escapeHtml) : renderExactApproval(exactApproval, escapeHtml))
        + (round ? renderRoundApproval(round, toolName, escapeHtml) : '');
    } else if (commandText && commandText !== title) { // the preview is dropped only where the first line already says it
      const clipped = commandText.length > COMMAND_PREVIEW_MAX_CHARS
        ? jt('approval.block.clippedCommand', '{command}… (+{count} more chars)', { command: commandText.slice(0, COMMAND_PREVIEW_MAX_CHARS), count: commandText.length - COMMAND_PREVIEW_MAX_CHARS })
        : commandText;
      const quoted = `<pre class="tool-approval-command"><code>${quotedArgumentMarkup(clipped, escapeHtml)}</code></pre>`;
      // A one-liner is shorter than the sentence describing it, so hiding it
      // behind a click costs more than it saves. Only a block gets folded.
      // Counted on the full text: the summary promises what the payload is,
      // not what survived the clip.
      const lineCount = commandText.split('\n').length;
      commandMarkup = lineCount > 1
        ? `<details class="tool-approval-disclosure inv-disclosure"><summary>`
          + `${escapeHtml(jt('approval.block.showAllLines', 'Show all {count} {unit}', { count: lineCount, unit: commandUnitNoun(toolName) }))}</summary>${quoted}</details>`
        : quoted;
    }
    // Three decisions, three buttons. The old checkbox-then-Allow pairing
    // hid a persistent policy change behind a modifier the reader could tick
    // and forget; a click on "Always allow" is that decision, and the scope
    // travels on the button that was pressed.
    const buttonIdentity = ` data-tool-call-id="${callIdAttr}" data-call-id="${callIdAttr}"`
      + `${approvalAttrMarkup}`;
    // A command offers Always allow only with a known, persistable scope (row 103).
    const commandScope = toolName === RUN_COMMAND_TOOL ? normalizeCommandScope(source.alwaysAllowScope) : null;
    const commandCopy = commandScope && commandScope.kind !== 'none' ? commandAlwaysAllowCopy(commandScope, escapeHtml) : null;
    const alwaysWithheld = sendsMessage || ownCardOnly || withholdsAllow || oneOffOnly
      || (toolName === RUN_COMMAND_TOOL && !commandCopy) || cardState === 'parked';
    // Session review 2026-11-17 D1: Python's Always is a grant for this chat only, and the button says so.
    const chatGrant = !commandCopy && source.alwaysAllowScope?.kind === 'chat';
    const alwaysTitle = commandCopy ? commandCopy.title : chatGrant
      ? jt('approval.block.alwaysForChatTitle', 'Allow this call and stop asking for {tool} for the rest of this chat', { tool: displayToolName })
      : jt('approval.block.alwaysAllowTitle', 'Allow this tool call and stop asking for {tool}', { tool: displayToolName });
    const alwaysAria = commandCopy ? commandCopy.ariaLabel : chatGrant
      ? jt('approval.block.alwaysForChatAriaLabel', 'Always allow {tool} for this chat', { tool: displayToolName })
      : jt('approval.block.alwaysAllowAriaLabel', 'Always allow {tool}', { tool: displayToolName });
    const alwaysLabelHtml = commandCopy ? commandCopy.labelHtml : escapeHtml(chatGrant
      ? jt('approval.block.alwaysForChat', 'Always for this chat') : jt('approval.block.alwaysAllow', 'Always allow'));
    const actionBtn = resolveActionButton();
    const identityDataset = {
      'tool-call-id': toolCallId,
      'call-id': toolCallId,
      ...(approvalId ? { 'approval-id': approvalId } : {}),
    };
    const alwaysAllowMarkup = alwaysWithheld ? ''
      : actionBtn({
        id: 'approve',
        variant: 'secondary',
        size: 'sm',
        className: 'tool-approve-btn tool-approve-always-btn',
        title: alwaysTitle,
        ariaLabel: alwaysAria,
        trustedHtml: alwaysLabelHtml,
        dataset: { 'approval-scope': 'always', ...identityDataset },
      });
    const scopeNote = commandScope && commandScope.kind === 'none'
      ? withholdsAllow ? '' : scopeNoteMarkup(escapeHtml(jt('approval.block.scopeNoteOnce', 'This command can only be allowed once.')))
      : scopeNoteMarkup(alwaysAllowMarkup && commandCopy ? commandCopy.noteHtml : '');
    // Row 87 C1: a Jenny-chat message to a chat it started offers a standing rule; the backend made the offer.
    const rememberButton = sessionMessage && source.rememberOffer === 'linked_children' ? resolveActionButton() : null;
    const rememberMarkup = rememberButton ? rememberButton({
      id: 'approve', variant: 'secondary', size: 'sm', className: 'tool-approve-btn tool-approve-always-btn',
      label: jt('approval.block.rememberLinked', 'Always allow for chats Jenny started'),
      dataset: { 'approval-scope': 'once', 'approval-remember': 'linked_children', 'tool-call-id': toolCallId, 'call-id': toolCallId,
        ...(approvalId ? { 'approval-id': approvalId } : {}) },
    }) : '';
    // One answer for this edit and every one listed under it. It is the first button when offered, and
    // "Allow once" turns quiet and says which one it means.
    const roundTotal = round ? round.length + 1 : 0;
    const roundButton = round ? resolveActionButton() : null;
    const roundMarkup = roundButton ? roundButton({
      id: 'approve', variant: 'primary', size: 'sm', className: 'tool-approve-btn',
      label: jt('approval.block.allowRound', 'Allow all {count}', { count: roundTotal }),
      title: jt('approval.block.allowRoundTitle', 'Allow this one and every one listed above'),
      ariaLabel: jt('approval.block.allowRoundAriaLabel', 'Allow all {count} {tool} calls', { count: roundTotal, tool: displayToolName }),
      dataset: { 'approval-scope': 'once', 'approval-round': 'true', 'tool-call-id': toolCallId, 'call-id': toolCallId,
        ...(approvalId ? { 'approval-id': approvalId } : {}) },
    }) : '';
    const actionButton = cardState === 'paused' ? resolveActionButton() : null;
    const resumeKey = normalizeText(source.resumeKey);
    const pausedActionsMarkup = `<div class="tool-approval-actions tool-approval-actions--paused">`
      + (actionButton && resumeKey ? actionButton({
        id: 'resume-paused-approval',
        label: jt('approval.block.resume', 'Resume'),
        variant: 'secondary',
        size: 'sm',
        className: 'resume-turn-action',
        ariaLabel: jt('approval.block.resumeAriaLabel', 'Resume the paused reply to answer'),
        title: jt('approval.block.resumeAriaLabel', 'Resume the paused reply to answer'),
        dataset: { 'resume-key': resumeKey },
      }) : '')
      + `<span class="tool-approval-paused-note">${escapeHtml(jt('approval.block.pausedNote', 'Resume to answer.'))}</span>`
      + `</div>`;
    // Row 186: a request kept for the owner. Allow once and Deny only, answered by the waiting request's own
    // id: no approval id, so the live click path never picks them up. Never Always allow, a round or a remember
    // offer. A card that withholds Allow keeps withholding it.
    const parkedButton = cardState === 'parked' ? resolveActionButton() : null;
    const parkedAnswered = source.parkedAnswered === true; // allowed; the turn is picking the answer up
    const parkedNote = cardState === 'parked' ? parkedNoteText({ askedAt: source.parkedAskedAt, expiresAt: source.parkedExpiresAt, origin: source.parkedOrigin }, source.now) : '';
    const parkedActionsMarkup = cardState !== 'parked' ? '' : `<div class="tool-approval-actions">`
      + (parkedButton && parkedId && !withholdsAllow ? parkedButton({
        id: 'approve-parked', variant: 'primary', size: 'sm', className: 'tool-approve-btn', disabled: parkedAnswered,
        label: jt('approval.block.allowOnce', 'Allow once'),
        title: jt('approval.block.waitingAllowTitle', 'Allow this tool call. The turn carries on from here.'),
        ariaLabel: jt('approval.block.allowOnceAriaLabel', 'Allow {tool} once', { tool: displayToolName }),
        dataset: { 'parked-id': parkedId },
      }) : '')
      + (parkedButton && parkedId ? parkedButton({
        id: 'deny-parked', variant: 'secondary', size: 'sm', className: 'tool-deny-btn', disabled: parkedAnswered,
        label: jt('approval.block.deny', 'Deny'),
        title: helperName ? jt('approval.block.helper.denyTitle', 'Deny this tool call. The helper goes on without it.')
          : jt('approval.block.waitingDenyTitle', 'Deny this tool call. The turn ends.'),
        ariaLabel: jt('approval.block.denyAriaLabel', 'Deny {tool}', { tool: displayToolName }),
        dataset: { 'parked-id': parkedId },
      }) : '')
      + `</div>${parkedNote ? `<p class="tool-approval-parked-note">${escapeHtml(parkedNote)}</p>` : ''}`;
    // What "always" covers is read before the buttons, so the note sits above them.
    const actionsMarkup = cardState === 'parked' ? parkedActionsMarkup : cardState === 'paused' ? pausedActionsMarkup : `${scopeNote}${rememberMarkup ? scopeNoteMarkup(escapeHtml(jt('approval.block.rememberLinkedNote',
      'Always allow saves a rule you can remove in Activity > Permissions. Each message is still recorded.'))) : ''}<div class="tool-approval-actions">`
      + roundMarkup
      + (withholdsAllow ? '' : actionBtn({
        id: 'approve',
        variant: roundMarkup ? 'secondary' : 'primary',
        size: 'sm',
        className: `tool-approve-btn${roundMarkup ? ' tool-approve-btn--quiet' : ''}`,
        title: ownCopy?.allow || jt('approval.block.allowTitle', 'Allow this tool call'),
        ariaLabel: ownCopy?.allow || jt('approval.block.allowOnceAriaLabel', 'Allow {tool} once', { tool: displayToolName }),
        label: ownCopy?.allow || (roundMarkup ? jt('approval.block.allowThisOne', 'Allow this one') : jt('approval.block.allowOnce', 'Allow once')),
        dataset: { 'approval-scope': 'once', ...identityDataset },
      }))
      + alwaysAllowMarkup + rememberMarkup
      + actionBtn({
        id: 'deny',
        variant: 'secondary',
        size: 'sm',
        className: 'tool-deny-btn',
        title: jt('approval.block.denyTitle', 'Deny this tool call'),
        ariaLabel: jt('approval.block.denyAriaLabel', 'Deny {tool}', { tool: displayToolName }),
        label: jt('approval.block.deny', 'Deny'),
        dataset: identityDataset,
      })
      + `</div>`;

    const approvalStatus = cardState === 'paused' || cardState === 'parked' ? cardState : 'pending';
    const block = `<div class="tool-approval-block"`
      + `${rowIdentity}`
      + `${mode === 'card' && approvalStatus !== 'pending' ? ` data-approval-status="${approvalStatus}"` : ''}>`
      // The one layout: the question, Jenny's line, a reason in full, the box, the facts line, the buttons.
      + (layout ? `${kickerMarkup}${promptMarkup}${consequenceMarkup}${commandMarkup}${factsMarkup}` : `${kickerMarkup}${promptMarkup}${policyMarkup}${commandMarkup}`)
      + `${actionsMarkup}</div>`;

    if (mode === 'inline') {
      // An exact-content message approval, or a request with no Allow, is decided only on its own
      // card, never by a batch.
      const row = `<div class="approval-gap-row" role="status" aria-live="polite"`
        + `${rowIdentity}`
        + `${sendsMessage || ownCardOnly || withholdsAllow ? ' data-approval-exact="true"' : ''}`
        + ` data-approval-status="${approvalStatus}">`
        + `${block}`
        + `</div>`;
      // Row 206 C11: a card that waits for an answer is drawn in the pane's dock; the chat keeps a row with no height.
      return source.docked === true && approvalStatus === 'pending' ? (dockModule()?.dockedRowMarkup?.(rowIdentity, row) || row) : row;
    }
    return block;
  }

  return {
    EXACT_APPROVAL_TOOLS,
    applyApprovalReceipt,
    approvalCardStateKey,
    approvalKeepsReceipt,
    deriveApprovalReceipt,
    formatParkedWhen,
    normalizeExactApproval,
    normalizeSessionMessageApproval,
    normalizeScheduleChangeApproval,
    scheduleChangeSubject: (value) => scheduleChangeSubject(normalizeScheduleChangeApproval(value)),
    normalizeSessionStopApproval,
    normalizeSettingsChangeApproval,
    renderApprovalBlock,
    resolveApprovalCardState,
    settingName,
    settingValueText,
    settingsChangeSubject: (value) => settingsChangeSubject(normalizeSettingsChangeApproval(value), 'pending'),
  };
});
