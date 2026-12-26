/* Team tab: a shared conversation's message box and approval card (row 123, slice 3-10; picks_3-10.md). Pure: a state
 * in, HTML out; every name escaped.
 *
 * The box (E27, rows 171-172, row 223 D1 A) is the #team composer (`composerParts`: code, @, attach, the Tools chip, the
 * hint, the model pill, then Ask Jenny and Send). Enter sends a message to the team; Ctrl+Enter, Ask Jenny or `@Jenny` in
 * the text asks Jenny. It comes in parts (`boxParts`) so the text field, built once by `composerFieldHtml`, is never in
 * compared markup: typing, the caret, an IME composition and undo survive redraws. A member who can only read gets the
 * read-only sentence in the field's place (`locked`). A picked model that went offline puts its line above the box and
 * holds Ask Jenny only; what each button may do is renderer-team-project-send-state.js's one decision (audit 4a).
 *
 * The approval card is the app's own builder (renderer/chat/renderer-approval-block.js, `oneOffOnly`: Allow and Deny)
 * with a caret joined to Allow (row 123 layout D1) whose menu holds the always choice: "Always allow edits in this project" for the
 * project's admins (E66), "Allow once and ask an admin for always" for writers, only for write_file and edit_file and never in Plan
 * mode, nor while the project's rules are paused (project files on: the host's gate answers nothing, so a rule would never fire; the
 * card offers the one-off answers only); then whose turn asked. A reader's card keeps Allow and Deny greyed, with the reason on them and in the who-line
 * (row 221 D1: greyed with a reason, never hidden). The card is drawn in the dock above the box (renderer-team-project-approvals.js). A write_file or edit_file card shows the exact fields the host sent
 * (`exact_approval`, row 175 F5: every reader of the conversation sees them, only a writer can press Allow and Deny); one
 * the host marked too large shows the card's note and withholds Allow; a host that sent none (an older one) keeps the
 * summary card. The summary is bounded (600 characters), bidi and zero-width characters
 * removed. While the team is not online (`connection`, row 175 F7, D3; audit X1) the rule says the draft is here to send on
 * reconnect, both buttons wait with that reason and the text stays; nothing fires on reconnect. Two or more approvals waiting in one turn give a writer
 * the batch banner (`batch`, item 15: "Allow all N" and "Deny all"; a reader gets none; "Allow all N" waits until each card was shown in the dock). Receipts name who answered at the time this client heard it, whose turn when another member answered, and
 * an always that did not land; a withdrawal names nobody. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../chat/renderer-approval-block'), require('./renderer-team-project-column'), require('./renderer-team-approval-review'), require('./renderer-team-project-send-state'));
    return;
  }
  root.rendererTeamProjectBox = factory(root.rendererApprovalBlock, root.rendererTeamProjectColumn, root.rendererTeamApprovalReview, root.rendererTeamProjectSendState);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (approvalBlock, column, review, sendState) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  const ALWAYS_TOOLS = new Set(['write_file', 'edit_file']);
  const BOX_ID = 'teamConversationInput';
  const HINT_ID = 'teamConversationHint'; // the rule under the box (beside Send on the Board's column): the box's description
  const KEYS_ID = 'teamConversationKeys'; // X3: the Plan shortcut and the way back, a visually hidden description of the field
  const PROMPT_MAX = 100_000;
  const SUMMARY_MAX = 600;

  const STOP_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="4.5" y="4.5" width="7" height="7" rx="1"/></svg>';
  // The #team composer's own icons (renderer-team-composer.js, renderer-team-attach.js).
  const AT_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="2.6"/><path d="M10.6 8v1.1a1.7 1.7 0 0 0 3.4 0V8a6 6 0 1 0-2.4 4.8"/></svg>';
  const CODE_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5"/></svg>';
  const CLIP_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13 7.6 8.1 12.5a3.2 3.2 0 0 1-4.6-4.6l5.3-5.3a2.1 2.1 0 0 1 3 3L6.6 10.8a1.1 1.1 0 0 1-1.5-1.5l4.6-4.6"/></svg>';
  const HASH_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6.5 2.5l-1 11M10.5 2.5l-1 11M3 6h10.5M2.5 10H13"/></svg>'; // the channel composer's # (renderer-team-composer-refs.js)
  // Composer spec C5: Ask Jenny's four-point sparkle, drawn in strokes.
  // Ask Jenny's sparkle: one drawing for the channel and Project Chat boxes (renderer-team-composer-bar.js, loaded before this file).
  const sparkHtml = () => (globalThis.rendererTeamComposerBar || (typeof require === 'function' ? require('./renderer-team-composer-bar') : null)).sparkHtml();

  const button = column.button;
  const inv = () => globalThis.inventory || {};
  const line = (text, acts = '') => '<div class="team-drive team-drive--above" role="status"><span dir="auto">' + escapeHtml(text) + '</span>' + acts + '</div>';

  // The line while nobody shares a GPU with the team (`gpu`: { team, canShare }), for this box and a channel's
  // (renderer-team-channel-controls.js). Only a member who can share gets the button; the Team tab's click handler opens Settings.
  const noGpuText = (team) => jt('team.conv.noGpu', 'Nobody is sharing a GPU with {team} right now, so Jenny cannot answer here yet.', { team });
  const noGpuHtml = (gpu) => line(noGpuText(gpu.team), gpu.canShare ? button('share-gpu', jt('team.conv.shareGpu', 'Share this PC’s GPU…'), { dataset: { 'team-tab-action': 'share-settings' } }) : '');

  // `s`: { role ('admin' | 'writer' | 'reader'; a team read-only member is a reader here), running, busy, note, boardHint (the
  // Board's line, or ''), gpu (null, or { team, canShare } when the team is connected and its GPU list is read and empty), prefs
  // (null, or the conversation controls' { tools, model, above, offline }), connection ('' while the team is online, else
  // 'offline' or 'reconnecting'), batch (null, or { count, allow, busy }: the approvals of one turn that wait together, how many
  // of them offer Allow, and whether a batch is being decided) } ->
  // { above, locked (what takes the field's place, or ''), composer (the field is shown), toolbar (a sentence with the controls), left, bar, below, lifecycle }.
  // Row 223 C4: there is no driver seat, so a writer's field is never replaced by a sentence; only a reader's is.
  function boxParts(s) {
    const below = (s.note ? '<p class="team-set-note team-drive__note" role="status">' + escapeHtml(s.note) + '</p>' : '') + (s.kept || '');
    const lifecycle = s.running ? 'streaming' : 'idle';
    if (s.role === 'reader') {
      return { above: '', locked: '<span dir="auto">' + escapeHtml(jt('settings.team.reason.projectReadOnly', 'You can read this project. Only its writers and admins can send.')) + '</span>',
        composer: false, left: '', bar: '', below, lifecycle };
    }
    // Nobody shares a GPU: a turn cannot be placed. The box stays usable, a GPU may appear while typing.
    const nobody = s.gpu ? noGpuHtml(s.gpu) : '';
    // The field's bar (the hint, Ask Jenny and Send, Stop on the Board) is composerParts's.
    return { above: nobody, locked: '', composer: true, left: '', bar: '', below, lifecycle };
  }

  // ------------------------------------------------------------ row 171: the #team composer

  // The #team composer's field, named after the conversation; built once, as `fieldHtml`.
  // The field's placeholder and name: "Message {title}", or a plain sentence while the conversation has no title.
  function placeholderOf(title = '', plan = false) {
    if (plan) return jt('team.plan.placeholder', 'Ask Jenny for a plan');
    const name = column.plain(title, 60);
    return name ? jt('team.conv.channelPlaceholder', 'Message “{title}”', { title: name }) : jt('team.conv.boxLabel', 'Message Jenny in this conversation');
  }
  // `prefix`: the conversation's own (renderer-team-project-conversation.js): two conversations in one document never share an id.
  function composerFieldHtml(title = '', prefix = '') {
    const label = placeholderOf(title);
    return '<textarea class="team-composer__input" id="' + escapeHtml(prefix + BOX_ID) + '" dir="auto" rows="1" spellcheck="true" data-composer-image-paste="true" maxlength="' + PROMPT_MAX + '" aria-label="' + escapeHtml(label)
      + '" placeholder="' + escapeHtml(label) + '" aria-describedby="' + escapeHtml(prefix + HINT_ID + ' ' + prefix + KEYS_ID) + '" data-project-input="prompt" data-dictation-target="team-box"></textarea>';
  }
  // X3: what the field's second description says (a visually hidden element of the shell, `keysHtml`), never the visible rule.
  const keysHtml = (prefix = '') => '<span class="sr-only" id="' + escapeHtml(prefix + KEYS_ID) + '">' + escapeHtml(jt('team.plan.keysHelp', 'Shift+Tab switches Plan mode. Press Escape first to move back.')) + '</span>';
  // Item 16: the composer's mic (its icon and title) on the dictation controller's generic target; greyed with its reason while dictation is off.
  function micHtml() {
    const on = globalThis.rendererDictationLive?.isEnabled?.() === true;
    const base = globalThis.rendererDictationController?.micButtonOptions?.() || {};
    return inv().actionButton({ ...base, plain: true, className: 'team-icon-btn', ariaLabel: jt('team.box.dictate', 'Dictate'), disabled: !on, dataset: { 'dictation-button': 'true' },
      title: on ? base.title : jt('team.box.dictateOff', 'Turn on dictation in Settings to use it here.') });
  }

  const icon = (action, label, title, svg, disabled) => inv().actionButton({ plain: true, className: 'team-icon-btn', ariaLabel: label, title, disabled,
    dataset: action ? { 'project-action': action } : {}, trustedHtml: svg });

  // The approvals of one turn waiting together (row 175 item 15): how many, and the two answers for all of them. "Allow all N" counts
  // the cards that offer Allow; with fewer than two it waits with its reason, and so it does while a card has not yet been the one
  // shown in the dock (`unseen`, Local Chat's own rule and words). A batch being decided greys both.
  function batchHtml(b) {
    if (!b || b.count < 2) return '';
    const waiting = jtn('approval.batch.waitingTools', b.count, { count: b.count }, '1 tool waiting for approval', '{count} tools waiting for approval');
    const allow = jt('team.conv.allowAll', 'Allow all {count}', { count: b.allow });
    const reason = b.allow < 2 ? jt('team.conv.allowAllFew', 'Fewer than two of these can be allowed together. Answer them one at a time.')
      : b.unseen > 0 ? jt('approval.dock.lookFirst', 'Look at each request first ({count} left)', { count: b.unseen }) : '';
    return '<div class="team-batch" data-team-batch="' + b.count + '" role="region" aria-label="' + escapeHtml(jt('approval.batch.pendingToolApprovals', 'Pending tool approvals')) + '">'
      + '<span class="team-batch__title" dir="auto">' + escapeHtml(waiting) + '</span><span class="team-batch__actions">'
      + button('allow-all', allow, { variant: 'primary', title: reason || allow, disabled: Boolean(b.busy || reason) })
      + button('deny-all', jt('approval.batch.denyAll', 'Deny all'), { disabled: Boolean(b.busy) }) + '</span></div>';
  }

  // The rule (row 223 D1 A; audit X7 order): under the box outside the Board, in the bar on the Board's column. The team not online
  // (X1: the draft stays, nothing is sent later); a reason that holds the primary action; a link refused or the Board's line; files
  // staged (they go to Jenny); Next up while her turn runs; then the keyboard rule for the draft's destination, or Plan mode's.
  function ruleText(s, d) {
    if (s.connection) return sendState.connectionWhy(s.connection);
    const blocked = s.board ? '' : sendState.footerReason(d);
    if (blocked) return blocked;
    if (s.refsHint) return s.refsHint; // row 223 Phase 7: a link refused, kept for the next team message, or a Board chip's board gone
    if (s.boardHint) return s.boardHint;
    if (s.board && !s.running && !s.planOn) return jt('team.conv.hintAsks', 'Enter asks Jenny');
    if (s.staged && !s.board && !s.jenny) return jt('team.conv.hintFiles', 'Files go to Jenny · Ctrl+Enter asks Jenny');
    if (s.running) return jt('team.conv.hintNextUp', 'Asking Jenny now joins Next up');
    if (s.jenny) return jt('team.conv.hintAsks', 'Enter asks Jenny');
    if (s.planOn) return jt('team.plan.hint', 'Plan mode · nothing changes until a plan is accepted');
    return jt('team.conv.hintRule', 'Enter sends · Ctrl+Enter asks Jenny');
  }

  // X2: the primary action names Enter, the secondary Ctrl+Enter; while her turn runs, that the ask joins Next up.
  const askTitle = (running) => (running ? jt('team.conv.askTitleRunning', 'Ask Jenny (Ctrl+Enter). Her turn is running, so this joins Next up.') : jt('team.conv.askTitle', 'Ask Jenny (Ctrl+Enter)'));
  const askEnterTitle = (running) => (running ? jt('team.conv.askEnterRunning', 'Ask Jenny (Enter). Her turn is running, so this joins Next up.') : jt('team.conv.askEnter', 'Ask Jenny (Enter)'));
  // Ask Jenny with its sparkle (C5): `team-ask-btn` beside Send, `team-ask-primary` (solid) when the draft names @Jenny. The label is a child of its own.
  function askButton(action, primary, st, title) {
    const label = jt('team.conv.ask', 'Ask Jenny');
    return inv().actionButton({ variant: primary ? 'primary' : 'secondary', size: 'sm', className: primary ? 'team-ask-primary' : 'team-ask-btn', title: st.reason || title, disabled: !st.enabled,
      ...(st.reason ? { ariaDescription: st.reason } : {}), dataset: { 'project-action': action },
      trustedHtml: sparkHtml() + '<span class="team-ask-btn__label">' + escapeHtml(label) + '</span>' });
  }
  // X7: what is staged, each group under where it goes for the action that takes it. Links go with Send; files only with Ask Jenny.
  function stagedHtml(refsHtml, filesHtml) {
    const dest = (text) => '<span class="team-staged__dest" dir="auto">' + escapeHtml(text) + '</span>';
    return (refsHtml ? dest(jt('team.conv.withSend', 'With Send')) + refsHtml : '') + (filesHtml ? dest(jt('team.conv.withAsk', 'With Ask Jenny')) + filesHtml : '');
  }

  // The paperclip: files for Jenny (renderer-team-project-queue.js `createStaged`), greyed with its reason while the team is not
  // online or eight files wait. The Board's column keeps it greyed: what is staged goes only with the Team tab's Ask Jenny.
  function attachIcon(s) {
    const label = jt('team.attach.button', 'Attach files');
    if (s.board) return icon('', label, jt('team.conv.attachOff', 'Attachments cannot be sent in project conversations yet'), CLIP_ICON, true);
    const why = s.connection ? jt('team.attach.buttonOffline', 'Attach files. Needs the team online') : (s.staged || 0) >= 8 ? jt('team.attach.buttonFull', 'Attach files. A message can carry up to 8 files.') : '';
    return icon('attach', label, why || jt('team.conv.attachTitle', 'Attach files or images'), CLIP_ICON, Boolean(why));
  }

  // `s`: boxParts's state, plus `idPrefix` (the conversation's, for the hint's id), `files` (item 13: the host serves files), `board`
  // (the Board's column, where the chip may scroll away), `jenny` (the text names `@Jenny`), `staged` (files waiting for Jenny),
  // `stagedWhy` (why they cannot go yet, or ''), `canStop` (the running turn's prompter or a project admin), and the send decision's
  // inputs (renderer-team-project-send-state.js: `empty`). Same output as boxParts, plus `rule` (the footer's words, ''
  // on the Board) and `asking` (the draft targets @Jenny). C4: `left` is the insert icons, a divider and Jenny's chips; `bar` is the
  // model pill, Ask Jenny and Send (row 223 D1 A). On the Board's column one Send asks Jenny, with Stop beside it, and the rule stays in the bar.
  function composerParts(s) {
    const parts = boxParts(s);
    const batch = s.role === 'reader' ? '' : batchHtml(s.batch);
    const tools = (s.prefs && s.prefs.tools) || '';
    const model = (s.prefs && s.prefs.model) || '';
    const above = parts.above + batch + ((s.prefs && s.prefs.above) || '');
    // A reader: the controls stay, disabled, with their reason in their popovers.
    if (!parts.composer) return s.prefs ? { ...parts, above, toolbar: true, left: tools, bar: model, rule: '', asking: false } : { ...parts, above: parts.above + batch, rule: '', asking: false };
    const d = sendState.decide(s);
    const at = s.board
      ? icon('', jt('team.composer.mention', 'Mention someone'), jt('team.conv.mentionOff', 'Mentions are not sent to Jenny'), AT_ICON, true)
      : icon('at-file', jt('team.conv.mention', 'Mention or insert a file'), jt('team.conv.mentionTitle', 'Mention a teammate, Jenny or a project file (or type @)'), AT_ICON, false);
    const link = jt('team.refs.button', 'Link a chat, a board or a decision (or type #)');
    const hash = s.board ? '' : icon('ref-open', link, link, HASH_ICON, false); // row 223 Phase 7 (C12): the `#` list, beside @ (not on the Board's column)
    const rule = ruleText(s, d);
    const hint = s.board ? '<span class="team-composer__hint" id="' + escapeHtml((s.idPrefix || '') + HINT_ID) + '" dir="auto">' + escapeHtml(rule) + '</span>' : '';
    const left = at + hash + icon('code', jt('team.composer.code', 'Code block'), jt('team.composer.code', 'Code block'), CODE_ICON, false) + attachIcon(s) + micHtml()
      + (tools ? '<span class="team-composer__sep" aria-hidden="true"></span>' + tools : '') + hint;
    const stop = s.running && s.canStop && s.board
      ? icon('stop', jt('team.conv.stopTitle', 'Stop this turn'), jt('team.conv.stopTitle', 'Stop this turn'), STOP_ICON, s.busy) : '';
    const why = (st) => (st.reason ? { ariaDescription: st.reason } : {});
    if (s.board) {
      const send = button('send', jt('team.conv.send', 'Send'), { variant: 'primary', title: d.ask.reason || askEnterTitle(s.running), ...why(d.ask), disabled: !d.ask.enabled });
      return { ...parts, above, left, bar: model + stop + send, rule: '', asking: false };
    }
    if (s.jenny) return { ...parts, above, left, bar: model + askButton('send', true, d.ask, askEnterTitle(s.running)), rule, asking: true };
    const send = button('send', jt('team.conv.send', 'Send'), { variant: 'primary', title: d.send.reason || jt('team.conv.sendTeamTitle', 'Send to the team (Enter)'), ...why(d.send), disabled: !d.send.enabled });
    return { ...parts, above, left, bar: model + askButton('ask', false, d.ask, askTitle(s.running)) + send, rule, asking: false };
  }

  // Whose turn asked, from the approval's prompter: "{Name}'s turn asked. …"; a reader's line says who can answer instead.
  const readerWhy = () => jt('team.conv.askedReadOnly', 'Only members who can write in this project can answer.');
  function whoLine(prompter, reader) {
    const text = reader ? (prompter ? jt('team.conv.askedBy', '{name}’s turn asked.', { name: prompter }) + ' ' : '') + readerWhy() : prompter
      ? jt('team.conv.whoAsked', '{name}’s turn asked. Anyone who can write in this project and is viewing this conversation can answer.', { name: prompter })
      : jt('team.conv.whoAskedNone', 'A turn asked. Anyone who can write in this project and is viewing this conversation can answer.');
    return '<p class="tool-approval-who" dir="auto">' + escapeHtml(text) + '</p>';
  }

  // A waiting card's record keeps no policy words, so the three tools that can wait
  // get the live card's words (approval_presentation.py); the card itself translates them.
  const FILE_POLICY_VOCABULARY = Object.freeze({ scope: 'Workspace files', consequence: 'May change data in this scope.' });
  const PARKED_POLICY_VOCABULARY = Object.freeze({ write_file: FILE_POLICY_VOCABULARY, edit_file: FILE_POLICY_VOCABULARY,
    run_command: Object.freeze({ scope: 'Local command execution', consequence: 'May run a local command and change local state.' }) });

  // `a`: a pending or a parked approval from the snapshot; `s`: { role, planMode, paused (the project's rules are paused: no always button), projectName, prompter (name or ''), busy, note,
  // askHtml, and row 223 Phase 5's me, nameOf, review (the conversation's { mode, sole_writer } or null), guidance (the open note box or null), changed (the file-changed state or null) }.
  function cardHtml(a, s) {
    const tool = String(a.tool_name || '');
    const summary = column.plain(a.summary, SUMMARY_MAX); // the first line of the earlier layout; quoted under the question in the one layout (row 206)
    const policy = (a.parked && !a.policy_scope && PARKED_POLICY_VOCABULARY[tool]) || { scope: a.policy_scope, consequence: a.policy_consequence };
    const card = approvalBlock.renderApprovalBlock({ mode: 'card', toolCallId: a.call_id || a.approval_id, approvalId: a.approval_id, toolName: tool,
      prompt: summary, commandText: summary, policyScope: policy.scope, policyConsequence: policy.consequence,
      reason: a.reason, oneOffOnly: true, ...(Object.hasOwn(a, 'exact_approval') ? { exactApproval: a.exact_approval } : {}) });
    // The chat's own card, edited as nodes: a reader's buttons are greyed with the reason; the always choice is a caret joined to Allow.
    const doc = (typeof document !== 'undefined' && document) || null;
    if (!doc) return card;
    const holder = doc.createElement('template');
    holder.innerHTML = card;
    const block = holder.content.firstElementChild;
    if (!block) return card;
    const actions = block.querySelector('.tool-approval-actions');
    const reader = s.role === 'reader';
    if (actions) {
      const why = reader ? readerWhy() : '';
      for (const b of actions.querySelectorAll('.tool-approve-btn, .tool-deny-btn')) { if (reader || s.busy) b.disabled = true; if (why) { b.title = why; b.setAttribute('aria-description', why); } }
      const admin = s.role === 'admin';
      const once = actions.querySelector('.tool-approve-btn[data-approval-scope="once"]');
      const deny = actions.querySelector('.tool-deny-btn');
      if (once) once.textContent = jt('team.conv.allow', 'Allow');
      if (!reader && ALWAYS_TOOLS.has(tool) && !s.planMode && !s.paused && once && deny) {
        // One Allow joined to a caret; the caret's menu (renderer-team-project-conversation-parts.js) holds the always choice and its note.
        const params = { tool: column.clean(tool, 64), project: s.projectName };
        const more = jt('team.conv.moreWays', 'More ways to allow');
        const split = doc.createElement('span');
        split.className = 'tool-approve-split';
        const caret = inv().actionButton({ variant: 'primary', size: 'sm', id: 'more', className: 'tool-approve-btn tool-approve-caret', ariaLabel: more, title: more, ariaHaspopup: 'menu', ariaExpanded: false,
          disabled: Boolean(s.busy), trustedHtml: column.CHEVRON, dataset: { 'approval-id': once.getAttribute('data-approval-id') || '', 'team-more': admin ? 'rule' : 'ask',
            'team-more-label': admin ? jt('team.conv.alwaysMenu', 'Always allow edits in this project') : jt('team.conv.askMenu', 'Allow once and ask an admin for always'),
            'team-more-note': admin ? jt('team.conv.alwaysNote', 'Always allow saves a rule for {tool} in this project, for everyone’s turns. You can change it under Always allowed on the project’s page.', params)
            : jt('team.conv.askNote', 'Ask for always lets the turn go on now and asks the project’s admins to always allow {tool} here. They can agree, narrow it or say no.', params) } });
        once.before(split);
        split.append(once);
        split.insertAdjacentHTML('beforeend', caret);
      }
    }
    // `askHtml` (row 175 F13, D8): Ask a teammate, from renderer-team-project-actions.js.
    block.insertAdjacentHTML('beforeend', whoLine(s.prompter, reader) + (s.askHtml || '') + (s.note ? '<p class="team-set-note" role="status">' + escapeHtml(s.note) + '</p>' : ''));
    review.decorate(block, a, s); // row 223 Phase 5: Deny…, facts, Second Eyes, the durable wait, Resume now, Not run
    return block.outerHTML;
  }

  // A receipt: { outcome ('allowed' | 'declined' | 'withdrawn' | 'changed'), approver (name), prompter (name or ''), time, asked (tool
  // or ''), rule (tool or ''), failed (the sentence of an always that did not land, or ''), what (the call it answered,
  // "Editing files · README.md", or '') }.
  function receiptHtml(r) {
    const rules = globalThis.rendererTeamProjectRules || require('./renderer-team-project-rules');
    const params = { name: r.approver, prompter: r.prompter, time: r.time, tool: rules.toolPhrase(column.clean(r.asked || r.rule, 64)) };
    let text;
    if (r.outcome === 'changed') text = jt('team.conv.notRunChanged', 'Not run: {name} allowed this at {time}, but the file had changed while it waited. Nothing was written.', params);
    else if (r.outcome === 'withdrawn') text = jt('team.conv.withdrawn', 'Withdrawn at {time}: the turn no longer asks.', params);
    else if (r.outcome === 'declined') text = r.prompter ? jt('team.conv.denied', '{name} denied this at {time}, in {prompter}’s turn', params) : jt('team.conv.deniedNoPrompter', '{name} denied this at {time}', params);
    else if (r.asked) text = r.prompter ? jt('team.conv.allowedAsked', '{name} allowed this once at {time}, in {prompter}’s turn, and asked the project’s admins to always allow {tool} here.', params)
      : jt('team.conv.allowedAskedNoPrompter', '{name} allowed this once at {time} and asked the project’s admins to always allow {tool} here.', params);
    else if (r.rule) text = r.prompter ? jt('team.conv.allowedRule', '{name} allowed this at {time}, in {prompter}’s turn, and saved a rule to always allow {tool} in this project.', params)
      : jt('team.conv.allowedRuleNoPrompter', '{name} allowed this at {time} and saved a rule to always allow {tool} in this project.', params);
    else text = r.prompter ? jt('team.conv.allowed', '{name} allowed this at {time}, in {prompter}’s turn', params) : jt('team.conv.allowedNoPrompter', '{name} allowed this at {time}', params);
    const decision = r.outcome === 'declined' ? 'denied' : r.outcome === 'withdrawn' || r.outcome === 'changed' ? 'withdrawn' : 'allowed';
    return '<div class="tool-approval-block" data-approval-status="resolved" data-approval-decision="' + decision + '"><p class="tool-approval-receipt" dir="auto">'
      + (r.what ? '<bdi class="team-receipt__what">' + escapeHtml(jt('team.conv.receiptWhat', '{what}:', { what: r.what })) + '</bdi> ' : '')
      + escapeHtml(r.failed ? text + ' ' + r.failed : text) + '</p></div>';
  }

  // The asker's outcome line (a request of theirs answered): { outcome, by (name), tool, folder, reason, project }.
  function outcomeHtml(o) {
    const rules = globalThis.rendererTeamProjectRules || require('./renderer-team-project-rules');
    const params = { name: o.by, tool: rules.toolPhrase(column.clean(o.tool, 64)), project: o.project, folder: column.clean(o.folder || '', 255), reason: column.clean(o.reason || '', 200) };
    const text = o.outcome === 'declined'
      ? jt('team.conv.outcomeDeclined', '{name} did not always allow {tool}: “{reason}” Each edit still asks.', params)
      : o.folder ? jt('team.conv.outcomeFolder', '{name} always allowed {tool} in {project}, in {folder} only.', params)
        : jt('team.conv.outcomeAllowed', '{name} always allowed {tool} in {project}.', params);
    return '<div class="turn-activity-row" role="status" data-team-outcome="' + escapeHtml(o.outcome) + '"><span class="turn-activity-label" dir="auto">' + escapeHtml(text) + '</span></div>';
  }

  // Whether the card of `a` offers Allow once: a write whose exact presentation is missing or too large has none (above), so a
  // batch never allows it. An older host that sends no presentation keeps the summary card, with Allow.
  function offersAllow(a) {
    if (!approvalBlock.EXACT_APPROVAL_TOOLS.has(String(a.tool_name || '')) || !Object.hasOwn(a, 'exact_approval')) return true;
    return Boolean(a.exact_approval) && typeof a.exact_approval === 'object' && a.exact_approval.too_large !== true;
  }

  return { noGpuText, noGpuHtml, boxParts, composerParts, stagedHtml, keysHtml, placeholderOf, composerFieldHtml, cardHtml, receiptHtml, outcomeHtml, offersAllow, BOX_ID, HINT_ID, PROMPT_MAX, ALWAYS_TOOLS };
});
