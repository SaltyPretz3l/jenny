/* Team tab: what row 223 Phase 5 adds to the approval card in the dock (the team approvals policy spec section 3).
 *
 * Pure builders, one card editor, and `createAskModal` (ephemeral form state for `Ask {name} to review`, delegating host sends). The card is the chat's own (renderer-team-project-box.js `cardHtml`);
 * `decorate` edits its nodes once the box has built them:
 *   - Deny… (D1 A): the Deny button opens `guidanceHtml` in the place of the actions, a note for Jenny sent with the deny;
 *   - the thread link reads Discuss in thread;
 *   - Review requested: who was asked to look, and the line for the person asked; Protected path (D3 A) with its caret greyed;
 *   - Second Eyes: Allow and its caret greyed on the asker's own write, with the reason (`lockOf`, as the host would refuse it);
 *   - a card that waits durably (a parked approval): Waiting for a writer, its note and who line, no Always;
 *   - Allowed, waiting for a GPU: `.team-approval-gpu` with Resume now; and the file-changed state (Not run).
 * `askFormHtml` is the ask form (renderer-team-project-actions.js owns its state). Text from the host or a member enters markup escaped
 * or as text content. The state a card is drawn from comes in `s` (box.cardHtml's: role, projectName, me, nameOf, review, guidance,
 * changed, busy, prompter). Strings are `team.review.*`. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTeamApprovalReview = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  const GUIDANCE_MAX = 800;
  const NOTE_MAX = 200;
  const WRITE_TOOLS = new Set(['edit_file', 'write_file', 'run_command']); // what Second Eyes covers (the host's list)
  const FIELD = '[data-review-field]';

  const count = (value) => [...String(value || '')].length;
  const need = (name, file) => globalThis[name] || (typeof require === 'function' ? require(file) : null);
  const actionButton = (o) => ((globalThis.inventory && globalThis.inventory.actionButton) || need('inventoryActionButton', '../inventory/action-button'))(o);
  const textField = (o) => need('inventoryTextField', '../inventory/text-field')(o);
  function checkbox(o) {
    const found = (globalThis.inventory && globalThis.inventory.checkbox) || need('inventoryCheckbox', '../inventory/checkbox');
    return (typeof found === 'function' ? found : found.checkbox)(o);
  }

  // A time of day, or a day and time ('date'), in the app's language and clock; '' for a value that is no time. The two
  // formatters are kept while the language and clock stay the same (a card is drawn on every redraw).
  const formats = { key: '', time: null, date: null };
  function stamp(kind, value) {
    const ms = typeof value === 'number' ? value : Date.parse(value);
    if (!Number.isFinite(ms)) return '';
    const i18n = globalThis.jennyI18n;
    const tag = i18n && typeof i18n.tag === 'function' ? i18n.tag() : undefined;
    const clock = (i18n && typeof i18n.timeOptions === 'function' && i18n.timeOptions()) || {};
    const key = String(tag) + JSON.stringify(clock);
    if (key !== formats.key) {
      formats.key = key;
      formats.time = new Intl.DateTimeFormat(tag, { hour: 'numeric', minute: '2-digit', ...clock });
      formats.date = new Intl.DateTimeFormat(tag, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', ...clock });
    }
    return (kind === 'time' ? formats.time : formats.date).format(new Date(ms));
  }

  // '' (no lock), 'second_eyes' or 'single_writer': whether this member's Allow is greyed as the host would refuse it.
  function lockOf(a, review, me) {
    if (!review || review.mode !== 'second_eyes' || !me || a.prompter_member_id !== me || !WRITE_TOOLS.has(String(a.tool_name || ''))) return '';
    return review.sole_writer === true ? 'single_writer' : 'second_eyes';
  }
  const lockWhy = (kind, project, tool) => (kind === 'single_writer'
    ? jt('team.review.oneWriter', 'Second Eyes is on, but you are the only writer in this project. Add another writer, or let any writer allow changes (Changing files, in the project’s settings).')
    : tool === 'run_command' ? jt('team.review.secondEyesCommand', 'Second Eyes is on in {project}: someone other than you must allow a command your turn asks for.', { project })
      : jt('team.review.secondEyes', 'Second Eyes is on in {project}: someone other than you must allow your turn’s changes.', { project }));
  // The ask line's label under a lock ('' keeps the usual one) and, for a lone writer, why it is greyed.
  function askState(a, s) {
    const kind = lockOf(a, s.review, s.me);
    return { label: kind === 'second_eyes' ? jt('team.review.askAllow', 'Ask a teammate to allow…') : '',
      why: kind === 'single_writer' ? jt('team.review.askNobody', 'Nobody else in {project} can allow changes.', { project: s.projectName || '' }) : '' };
  }

  // ------------------------------------------------------------ the guidance box (D1 A) and the ask form

  const guidanceHint = (n) => jt('team.review.guidanceHint', 'Optional. Jenny reads it with your name and carries on. {n} of 800 characters.', { n });
  // The DOM id of a card's reason text, which its greyed controls are described by (audit R1: a reason is text on the card, not a tooltip alone).
  const reasonId = (kind, a) => 'review-' + kind + '-' + String((a && a.approval_id) || '').replace(/[^A-Za-z0-9_-]/g, '');
  const blankWhy = () => jt('team.review.guidanceBlank', 'Write what Jenny should do instead, or use Deny without a note.');
  const sendTitle = () => jt('team.review.guidanceSendTitle', 'Deny this change and give Jenny your note');

  /** Deny… opened: the note, then the three buttons. `text` is what was typed; `busy` while an answer is out. */
  function guidanceHtml(a, text, busy) {
    const id = String(a.approval_id || '');
    const blank = !String(text || '').trim();
    const data = { 'approval-id': id };
    const button = (action, label, title, extra = {}) => actionButton({ id: action, label, title, size: 'sm', dataset: data, ...extra });
    return '<div class="team-approval-guidance" role="group" data-approval-id="' + escapeHtml(id) + '" aria-label="' + escapeHtml(jt('team.review.guidanceLabel', 'Tell Jenny what to do instead')) + '">'
      + textField({ className: 'team-approval-guidance__field', multiline: true, rows: 3, maxLength: GUIDANCE_MAX, value: text, disabled: busy, spellcheck: true, label: jt('team.review.guidanceLabel', 'Tell Jenny what to do instead'),
        hint: guidanceHint(count(text)), dataset: { 'review-field': 'guidance', ...data } })
      + '<p class="tool-approval-parked-note" id="' + escapeHtml(reasonId('guidance', a)) + '" data-review-note="guidance-blank" dir="auto"' + (blank ? '' : ' hidden') + '>' + (blank ? escapeHtml(blankWhy()) : '') + '</p>'
      + '<div class="tool-approval-actions">'
      + button('guidance-send', jt('team.review.guidanceSend', 'Deny and tell Jenny'), blank ? blankWhy() : sendTitle(), { className: 'tool-deny-btn', disabled: busy || blank,
        attrs: blank ? { 'aria-describedby': reasonId('guidance', a) } : {} })
      + button('guidance-plain', jt('team.review.guidancePlain', 'Deny without a note'), jt('team.review.guidancePlainTitle', 'Deny this change without telling Jenny anything. The turn ends.'), { className: 'tool-deny-btn', disabled: busy })
      + button('guidance-cancel', jt('team.projects.cancel', 'Cancel'), jt('team.review.guidanceCancelTitle', 'Go back to the card’s buttons'), { variant: 'ghost', disabled: busy })
      + '</div></div>';
  }
  /** The box after a keystroke: the counter and Deny and tell Jenny, without drawing the card again. */
  function syncGuidance(boxEl, text) {
    const hint = boxEl.querySelector('.inv-text-field-hint');
    if (hint) hint.textContent = guidanceHint(count(text));
    const send = boxEl.querySelector('[data-action="guidance-send"]');
    if (!send) return;
    const blank = !String(text || '').trim();
    send.disabled = blank;
    send.title = blank ? blankWhy() : sendTitle();
    const why = boxEl.querySelector('[data-review-note="guidance-blank"]');
    if (why) { why.textContent = blank ? blankWhy() : ''; why.hidden = !blank; }
    if (blank && why && why.id) send.setAttribute('aria-describedby', why.id); else send.removeAttribute('aria-describedby');
  }

  const askHint = (n) => jt('team.review.askHint', 'Optional. {n} of 200 characters.', { n });
  const askFormHtml = () => '';
  /** Modal spec for the ask form once a teammate is picked: `f` is { approvalId, memberId?, name, note, tag, busy, error? }. */
  function askFormSpec(f) {
    const id = String(f.approvalId || '');
    const safe = id.replace(/[^A-Za-z0-9_-]/g, '') || 'ask';
    const data = { 'approval-id': id };
    const params = { name: f.name };
    const bodyHtml = '<div class="team-modal-form team-approval-ask" data-approval-ask data-approval-id="' + escapeHtml(id) + '">'
      + textField({ id: 'teamAskNote-' + safe, maxLength: NOTE_MAX, value: f.note, disabled: f.busy, label: jt('team.review.askNote', 'Note for {name}', params), hint: askHint(count(f.note)), dataset: { 'review-field': 'note', ...data } })
      + checkbox({ id: 'teamAskTag-' + safe, checked: f.tag, disabled: f.busy, label: jt('team.review.askTag', 'Show “Review requested from {name}” on this card', params), dataset: { 'review-field': 'tag', ...data } })
      + (f.error ? '<p class="team-set-note" role="status" dir="auto">' + escapeHtml(f.error) + '</p>' : '') + '</div>';
    return {
      key: 'ask:' + id + ':' + String(f.memberId || f.name || ''),
      title: jt('team.review.askGroup', 'Ask {name} to review', params),
      summary: jt('team.review.askLead', 'Ask {name} to review this change. They are told in the Team tab, with your note.', params),
      bodyHtml,
      actions: [
        { id: 'cancel', label: jt('team.projects.cancel', 'Cancel'), variant: 'secondary', disabled: f.busy },
        { id: 'send', label: jt('team.review.askSend', 'Ask {name}', params), variant: 'primary', disabled: f.busy },
      ],
      initialFocus: 'field',
      submitAction: 'send',
      canClose: () => !f.busy,
    };
  }
  const syncAsk = (formEl, note) => { const hint = formEl && formEl.querySelector('.inv-text-field-hint'); if (hint) hint.textContent = askHint(count(note)); };

  /** Controller for the `Ask {name} to review` modal over a shared `createModalHost`. Returns `{ open, drop, sync, isActive, matches }`. */
  function createAskModal({ modal, isDisposed, canAsk, snapshot, root, nameOf, send, askButton }) {
    let form = null;
    let sig = '';
    function alive(id) {
      if (!canAsk()) return false;
      const snap = snapshot();
      const found = [...((snap && snap.pending_approvals) || []), ...((snap && snap.parked_approvals) || [])].find((a) => a && a.approval_id === id);
      if (!found || found.state === 'ready_waiting_gpu' || (found.decision && found.decision.verdict)) return false;
      const region = root.querySelector('[data-conv-region="live"]');
      return !region || [...region.querySelectorAll('.approval-gap-row[data-tool-call-id]')].some((r) => r.getAttribute('data-tool-call-id') === id);
    }
    function drop() {
      form = null;
      sig = '';
    }
    function onField(current, el) {
      if (form !== current || !el || !el.dataset) return;
      if (el.dataset.reviewField === 'tag') {
        current.tag = el.checked;
        el.closest('.inv-checkbox')?.classList.toggle('inv-checkbox--on', el.checked);
        return;
      }
      if (el.dataset.reviewField !== 'note') return;
      if (count(el.value) > NOTE_MAX) el.value = [...el.value].slice(0, NOTE_MAX).join('');
      current.note = el.value;
      syncAsk(el.closest('[data-approval-ask]'), current.note);
    }
    async function submit() {
      const current = form;
      if (!current || current.busy) return;
      if (!alive(current.approvalId)) {
        drop();
        modal.close({ restore: false, reason: 'close' });
        return;
      }
      const note = current.note.trim();
      current.busy = true;
      current.error = '';
      sync();
      let failed = '';
      const sent = await send(current.memberId, current.approvalId, { ...(note ? { note } : {}), tag_approval: current.tag }, (msg) => { failed = msg; });
      if (isDisposed()) return;
      current.busy = false;
      current.error = failed;
      if (form !== current) return;
      if (sent) { drop(); modal.sync(null); } else if (!sync()) modal.sync(null);
    }
    function sync() {
      if (isDisposed() || !form) return false;
      if (!alive(form.approvalId)) { drop(); return false; }
      const current = form;
      const name = nameOf(current.memberId);
      const nextSig = [current.approvalId, current.memberId, current.busy, current.error, name].join('\0');
      const key = 'ask:' + current.approvalId + ':' + current.memberId;
      if (modal.isOpen() && modal.key() === key && sig === nextSig) return true;
      sig = nextSig;
      const handleField = (event) => onField(current, event.target);
      modal.sync({
        ...askFormSpec({ ...current, name }),
        onAction: (action) => { if (action === 'send') void submit(); },
        onInput: handleField,
        onChange: handleField,
        onClose: () => { if (form === current) drop(); },
        restoreFocus: () => askButton(current.approvalId) || root.querySelector('.approval-dock button:not([disabled])') || root,
      });
      return true;
    }
    return {
      open(memberId, approvalId) {
        form = { approvalId, memberId, note: '', tag: true, busy: false, error: '' };
        sig = '';
        if (!sync()) modal.sync(null);
      },
      drop,
      sync,
      isActive: () => Boolean(form),
      matches: (approvalId) => Boolean(form && form.approvalId === approvalId),
    };
  }

  // ------------------------------------------------------------ editing the card's nodes

  // Greyed with its reason: the tooltip, and `by` (the id of the reason's text on the card) as its description.
  const off = (el, why, by) => { el.disabled = true; el.title = why; if (by) el.setAttribute('aria-describedby', by); else el.setAttribute('aria-description', why); };
  function make(doc, tag, className, content, attrs = {}) {
    const el = doc.createElement(tag);
    el.className = className;
    if (content) el.textContent = content;
    for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
    return el;
  }
  function head(block, text, dot) {
    const prompt = block.querySelector('.tool-approval-prompt');
    if (prompt) prompt.textContent = text;
    const mark = block.querySelector('.tool-approval-dot');
    if (mark && dot) mark.className = 'status-dot status-dot--' + dot + ' tool-approval-dot';
  }
  function who(block, text) { const line = block.querySelector('.tool-approval-who'); if (line && text) line.textContent = text; }
  function fact(block, key, text, id) {
    const doc = block.ownerDocument;
    let list = block.querySelector('.tool-approval-facts');
    if (!list) {
      list = make(doc, 'ul', 'tool-approval-facts');
      const anchor = block.querySelector('.tool-approval-actions');
      if (anchor) anchor.before(list); else block.append(list);
    }
    list.append(make(doc, 'li', 'tool-approval-fact', text, { 'data-review-fact': key, ...(id ? { id } : {}) }));
  }
  const note = (block, key, text, id) => make(block.ownerDocument, 'p', 'tool-approval-parked-note', text, { 'data-review-note': key, ...(id ? { id } : {}) });
  const nameOf = (s, id) => (s.nameOf || String)(id);
  const youOr = (s, id) => (id && id === s.me ? jt('team.review.you', 'you') : nameOf(s, id));

  function facts(block, a, s) {
    const r = a.requested_reviewer;
    if (r && r.member_id) {
      const params = { name: nameOf(s, r.member_id), by: nameOf(s, r.by), note: r.note || '' };
      const toMe = r.member_id === s.me;
      if (r.note) fact(block, 'requested', toMe ? jt('team.review.askedYou', '{by} asked you to review this · “{note}”', params) : jt('team.review.requestedFrom', 'Review requested from {name} · “{note}”', params));
      else fact(block, 'requested', toMe ? jt('team.review.askedYouBare', '{by} asked you to review this', params) : jt('team.review.requestedFromBare', 'Review requested from {name}', params));
    }
    if (a.protected_path) fact(block, 'protected', jt('team.review.protectedFact', 'Protected path: {path}. No rule ever allows it; a person always decides.', { path: a.protected_path }), reasonId('protected', a));
    collision(block, a.collision, s);
  }

  // Row 145 C5 (design spec 3.3): a command's card. `exec` is the host's { cwd, mode, limit_seconds, protected_paths } and untrusted
  // text: every part is set with textContent, and a part of the wrong type is left out.
  const COMMAND_LIMIT_DEFAULT = 120;
  const PATHS_SHOWN = 3;
  function limitText(value) {
    const total = Number.isFinite(value) && value >= 1 ? Math.round(value) : COMMAND_LIMIT_DEFAULT;
    if (total % 60 === 0) {
      const n = total / 60;
      return n === 1 ? jt('team.review.cmdMinute', '1 minute') : jt('team.review.cmdMinutes', '{n} minutes', { n });
    }
    return total === 1 ? jt('team.review.cmdSecond', '1 second') : jt('team.review.cmdSeconds', '{n} seconds', { n: total });
  }
  function pathList(list) {
    const shown = list.slice(0, PATHS_SHOWN).join(', ');
    return list.length > PATHS_SHOWN ? jt('team.review.cmdMorePaths', '{paths} and {n} more', { paths: shown, n: list.length - PATHS_SHOWN }) : shown;
  }
  function commandFacts(block, a) {
    const exec = a.exec && typeof a.exec === 'object' && !Array.isArray(a.exec) ? a.exec : null;
    const list = block.querySelector('.tool-approval-facts');
    if (list) list.replaceChildren(); // the chat's scope, consequence and Why chips give way to the four below
    for (const el of block.querySelectorAll('.tool-approval-why, .tool-approval-policy-fallback')) el.remove();
    const cwd = exec && typeof exec.cwd === 'string' ? exec.cwd.trim() : '';
    if (cwd && cwd !== '.') fact(block, 'command-cwd', jt('team.review.cmdCwd', 'Runs in {folder}', { folder: cwd }));
    if (exec && exec.mode === 'copy') fact(block, 'command-mode', jt('team.review.cmdCopy', 'Isolated copy: it works on a throwaway copy of the project. Nothing it changes is kept.'));
    else if (exec && exec.mode === 'synced') {
      const paths = Array.isArray(exec.protected_paths) ? exec.protected_paths.filter((one) => typeof one === 'string' && one) : [];
      fact(block, 'command-mode', paths.length
        ? jt('team.review.cmdSyncedProtected', 'Synced: it can change this project’s files. Each changed file can be undone from Changes. Protected paths ({paths}) are left alone.', { paths: pathList(paths) })
        : jt('team.review.cmdSynced', 'Synced: it can change this project’s files. Each changed file can be undone from Changes.'));
    }
    fact(block, 'command-limit', jt('team.review.cmdLimit', 'No internet. It stops by itself after {limit}.', { limit: limitText(exec ? exec.limit_seconds : undefined) }));
    fact(block, 'command-always', jt('team.review.cmdAlways', 'Commands ask every time. No rule can allow one.'));
  }
  // The title, the facts and the Allow tooltip of a command's card; Deny…'s tooltip is set in `decorate`, with the rest of Deny….
  function commandCard(block, a, reader) {
    head(block, jt('team.review.cmdTitle', 'Run this command?'));
    commandFacts(block, a);
    const allow = block.querySelector('.tool-approve-btn[data-approval-scope="once"]');
    if (reader || !allow) return;
    allow.title = jt('team.review.cmdAllowTitle', 'Run this command once');
    allow.setAttribute('aria-label', jt('team.review.cmdAllowLabel', 'Allow this command once'));
  }

  // Row 223 Phase 6: who changed this card's file lately, in which chat. A person's own change names what they did; Jenny's
  // names who asked and who (or which rule) allowed it.
  function editedBy(e, s) {
    const name = youOr(s, e.prompter_member_id) || jt('team.review.someone', 'a member');
    if (e.source === 'inline_edit') return jt('team.review.editedInFiles', '{name} edited it in Files', { name });
    if (e.source === 'upload') return jt('team.review.uploadedIt', '{name} uploaded it', { name });
    if (e.source === 'revert') return jt('team.review.revertedIt', '{name} reverted it', { name });
    const allowed = e.rule ? jt('team.review.ruleAllowed', 'allowed by a project rule')
      : e.approver_member_id ? jt('team.review.nameAllowed', '{name} allowed', { name: youOr(s, e.approver_member_id) }) : '';
    return [jt('team.review.nameAsked', '{name} asked', { name }), allowed].filter(Boolean).join(', ');
  }
  function collision(block, c, s) {
    if (!c || typeof c.path !== 'string') return;
    const e = c.edited;
    if (e) {
      const where = e.title ? jt('team.review.inChat', 'in {title}', { title: e.title }) : jt('team.review.inFiles', 'in Files');
      fact(block, 'collision', jt('team.review.collisionFact', '{file} was changed at {time} {where} ({who}). Allowing this may undo that work.',
        { file: c.path, time: stamp('time', e.at), where, who: editedBy(e, s) }));
      const item = block.querySelector('[data-review-fact="collision"]');
      if (item) {
        item.append(' ');
        item.insertAdjacentHTML('beforeend', actionButton({ plain: true, className: 'team-thread-link', label: jt('team.review.openChanges', 'Open in Changes'),
          title: jt('team.review.openChangesTitle', 'See this file’s recent changes and who made them'), dataset: { 'project-action': 'changes-open', 'changes-path': c.path } }));
      }
    }
    if (c.pending) fact(block, 'collision-pending', jt('team.review.alsoWaiting', 'Also waiting for approval in {title}.', { title: c.pending.title || jt('team.review.otherChat', 'another chat') }));
  }

  function waiting(block, a, s) {
    head(block, jt('team.review.waitingHead', 'Waiting for a writer'), 'pending');
    const actions = block.querySelector('.tool-approval-actions');
    if (actions) {
      actions.after(note(block, 'waiting', jt('team.review.waitingNote', 'Waiting since {time}. Kept until {until}; after that nothing runs. No team GPU is held while it waits.',
        { time: stamp('time', a.parked_at), until: stamp('date', a.expires_at) })));
    }
    if (s.role === 'reader') return;
    who(block, s.prompter ? jt('team.review.waitingWho', '{name}’s turn asked. Anyone who can write in this project can answer, now or later, even after the host restarts.', { name: s.prompter })
      : jt('team.review.waitingWhoNone', 'A turn asked. Anyone who can write in this project can answer, now or later, even after the host restarts.'));
  }

  function lock(block, kind, s, a) {
    const why = lockWhy(kind, s.projectName || '', a.tool_name);
    const id = reasonId('lock', a);
    for (const b of block.querySelectorAll('.tool-approve-btn')) off(b, why, id);
    const actions = block.querySelector('.tool-approval-actions');
    if (actions) actions.after(note(block, 'lock', why, id));
    who(block, kind === 'single_writer' ? jt('team.review.singleWho', 'Your turn asked. Nobody else can allow it yet; you can still deny it.')
      : jt('team.review.secondEyesWho', 'Your turn asked. Another writer or an admin of {project} must allow it; you can still deny it.', { project: s.projectName || '' }));
  }

  // Allowed, and the host waits for a team GPU: the actions become the line and Resume now.
  function gpu(block, a, s, reader) {
    const doc = block.ownerDocument;
    const by = a.decision && a.decision.by;
    head(block, jt('team.review.gpuHead', 'Allowed by {name}', { name: youOr(s, by) }), 'pending');
    const why = reader ? jt('team.conv.askedReadOnly', 'Only members who can write in this project can answer.') : '';
    const whyId = reasonId('reader', a);
    const described = why ? { 'aria-describedby': whyId } : {};
    const resume = actionButton({ id: 'resume', label: jt('team.review.resume', 'Resume now'), size: 'sm', disabled: Boolean(why || s.busy), ariaBusy: Boolean(s.busy), attrs: described,
      title: why || jt('team.review.resumeTitle', 'Check for a team GPU now and carry on if one can run this chat'), dataset: { 'approval-id': String(a.approval_id || '') } });
    // The Allow can still be withdrawn: a stale or mistaken Allow is denied here (the turn ends, nothing runs).
    const deny = actionButton({ id: 'deny', label: jt('team.review.gpuDeny', 'Deny'), size: 'sm', className: 'tool-deny-btn', disabled: Boolean(why || s.busy),
      attrs: described, title: why || jt('team.review.gpuDenyTitle', 'Withdraw this Allow and end the turn. Nothing runs.'), dataset: { 'approval-id': String(a.approval_id || '') } });
    const holder = make(doc, 'div', 'team-approval-gpu', '', { 'data-review-state': 'gpu' });
    const line = make(doc, 'p', '');
    const dot = make(doc, 'span', '', '', { 'aria-hidden': 'true' });
    dot.className = 'status-dot status-dot--pending';
    line.append(dot,
      doc.createTextNode(jt('team.review.gpuWait', 'Waiting for a team GPU that can run this chat. Nothing runs until you or a teammate press Resume.')));
    const row = make(doc, 'div', 'tool-approval-actions');
    row.innerHTML = resume + deny;
    holder.append(line, row);
    if (why) holder.append(note(block, 'reader', why, whyId)); // the reason is on the card, beside the greyed buttons
    const actions = block.querySelector('.tool-approval-actions');
    if (actions) actions.replaceWith(holder);
    for (const el of block.querySelectorAll('.team-conv-ask')) el.remove();
    if (reader) return;
    who(block, jt('team.review.gpuWho', 'Asked {asked} by {name}’s turn · allowed {allowed} by {by}. Kept until {until}.', { asked: stamp('time', a.parked_at),
      name: s.prompter || nameOf(s, a.prompter_member_id), allowed: stamp('time', a.decision && a.decision.at), by: youOr(s, by), until: stamp('date', a.expires_at) }));
  }

  // The refusal team_approval_target_changed: the card says it did not run and offers nothing.
  function changed(block, a, s) {
    head(block, jt('team.review.changedHead', 'Not run: {path} changed while this approval waited', { path: a.target_path || jt('team.review.changedFile', 'the file') }), 'error');
    const body = jt('team.review.changedBody', 'You allowed it at {time}, but the file is no longer what Jenny read. Nothing was written and no GPU time was used. Ask Jenny again to work on the current file.',
      { time: s.changed.at || '' });
    const actions = block.querySelector('.tool-approval-actions');
    if (actions) actions.replaceWith(make(block.ownerDocument, 'p', 'tool-approval-parked-note', body, { 'data-review-state': 'changed' }));
    for (const el of block.querySelectorAll('.team-conv-ask, .tool-approval-facts')) el.remove();
    if (a.parked_at) who(block, jt('team.review.changedWho', '{name}’s turn asked at {time}.', { name: s.prompter || nameOf(s, a.prompter_member_id), time: stamp('time', a.parked_at) }));
  }

  /** Edits the card `block` that cardHtml built for `a` (a pending or a parked approval) in state `s`. */
  function decorate(block, a, s) {
    const reader = s.role === 'reader';
    const thread = block.querySelector('.team-plan-thread [data-project-action="thread-reply"]');
    if (thread) { thread.textContent = jt('team.review.discuss', 'Discuss in thread'); thread.title = jt('team.review.discussTitle', 'Talk it over with your team beside the chat. Jenny does not read threads.'); }
    if (s.changed) { changed(block, a, s); return; }
    if (a.parked && a.state === 'ready_waiting_gpu') { gpu(block, a, s, reader); return; }
    const isCommand = a.tool_name === 'run_command';
    if (isCommand) commandCard(block, a, reader);
    facts(block, a, s);
    const caret = block.querySelector('.tool-approve-caret');
    if (a.parked) { waiting(block, a, s); if (caret) caret.remove(); }
    const kind = reader ? '' : lockOf(a, s.review, s.me);
    if (kind) lock(block, kind, s, a);
    else if (caret && a.protected_path && !a.parked) off(caret, jt('team.review.protectedCaret', 'Protected paths are never always allowed.'), reasonId('protected', a));
    const deny = block.querySelector('.tool-deny-btn');
    if (reader || !deny) return;
    deny.textContent = jt('team.review.denyMore', 'Deny…');
    deny.title = isCommand ? jt('team.review.cmdDenyTitle', 'Deny this command. You can tell Jenny what to do instead.') : jt('team.review.denyMoreTitle', 'Deny this change. You can tell Jenny what to do instead.');
    if (isCommand) deny.setAttribute('aria-label', jt('team.review.cmdDenyLabel', 'Deny this command'));
    deny.setAttribute('data-action', 'deny-guidance');
    const actions = block.querySelector('.tool-approval-actions');
    if (s.guidance && actions) { actions.insertAdjacentHTML('beforebegin', guidanceHtml(a, s.guidance.text || '', Boolean(s.busy))); actions.remove(); }
  }

  /** The review field that holds the keyboard (a note or the tag): { id, name, start, end }, or null. */
  function fieldOf(el) {
    if (!el || !el.dataset || !el.dataset.reviewField) return null;
    return { id: el.dataset.approvalId || '', name: el.dataset.reviewField, start: typeof el.selectionStart === 'number' ? el.selectionStart : null, end: typeof el.selectionEnd === 'number' ? el.selectionEnd : null };
  }
  /** The keyboard back into the same field of a card drawn again, at the same place in its text. True when it was given. */
  function restoreField(cardEl, f) {
    const el = cardEl && f ? Array.from(cardEl.querySelectorAll(FIELD)).find((one) => one.dataset.reviewField === f.name && one.dataset.approvalId === f.id) : null;
    if (!el || el.disabled) return false;
    el.focus({ preventScroll: true });
    if (f.start !== null && typeof el.setSelectionRange === 'function') { try { el.setSelectionRange(f.start, f.end); } catch (_error) { /* a field with no text range */ } }
    return true;
  }

  return { GUIDANCE_MAX, NOTE_MAX, WRITE_TOOLS, lockOf, askState, guidanceHtml, syncGuidance, askFormHtml, askFormSpec, createAskModal, syncAsk, decorate, fieldOf, restoreField, stamp, count };
});
