/* Team tab: "Always allowed" on a project page (row 123, slice 3-10; the owner's design in picks_3-10.md fork 3,
 * on the host's rules from slice 3-12, TEAM_PROJECTS_SPEC "3-12 as built").
 *
 * The page's line "Without asking" (row 273): the sentence (non-admins add how to ask), the rules in force (what Jenny may do,
 * where, set by, Remove for admins) and an admin's "Add a rule". An admin's waiting requests stand at the top of the page
 * (`waitingHtml()`: "{Name} asks: …" with Allow, Only one folder… and No…, the same tool and where form). The list is read with
 * `projectRules` when the page opens and again on the project's `rules_changed` and `rule_requests` pushes; nothing
 * is kept after the page closes. One answer wins (the host's rule); a losing answer shows its reason's sentence.
 *
 * Paused (file tools on a team host, row 123; Second Eyes, row 223 Phase 5): while the last good answer says `paused: 'file_tools'`
 * the host's owner has turned project files on, and while it says `paused: 'second_eyes'` the project's review policy needs a
 * second person for every change; either way every change asks a person whatever these rules say. The section then says so
 * (each reason in its own sentence and button title), keeps the list (dimmed, `aria-disabled`) and draws every button disabled
 * with the reason as its title; a click does nothing and no form stays open. Without `paused` the markup is what it was.
 *
 * Bounds (the host's): 32 rules, 16 open requests. The forms check the folder and the decline reason as main does
 * (column.checkFolder, column.checkReason: `..`, a hidden or absolute folder, a backslash, a trailing slash, more than
 * 8 segments, bidi and zero-width characters; a reason of 1 to 200 visible characters), so a payload main would refuse
 * is never sent and the person reads team_rule_folder_invalid's or team_rule_reason_invalid's sentence. The form's
 * typed fields are kept across redraws by the page (column.writeKeeping).
 *
 * `createRules({ teamId, projectId, call, isAdmin(), nameOf(id), conversationTitle(id), timeText(ms), errorText(error),
 * onChange() })` -> { rows(), waitingHtml(), onClick(target), onInput(target),
 * onSelect(target), refresh(), dispose() }.
 *
 * `createPausedWatch({ read(), clock(), live(), redraw() })` -> { paused(), check() }: the conversation's own read of the same
 * state, for its approval cards (OD-2: while paused a card offers no "Always allow" and no "Allow once, ask for always", since
 * no rule would ever fire). `check()` reads `projectRules` when an approval waits (at most every 30 s, and again after 5 s
 * when a read failed); `paused()` is true until a read said it is not (fail closed), and `redraw()` runs when it changes. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-project-column'), require('./renderer-team-set-rows'));
    return;
  }
  root.rendererTeamProjectRules = factory(root.rendererTeamProjectColumn, root.rendererTeamSetRows);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (column, setRows) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, Object.assign({ count }, params || {})); };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const teamModal = () => globalThis.rendererTeamModal || (typeof module === 'object' && module.exports ? require('./renderer-team-modal') : null);

  const TOOLS = Object.freeze(['edit_file', 'write_file']);
  const FOLDER_MAX = 255;
  const REASON_MAX = 200;
  const RECHECK_MS = 30_000;
  const RETRY_MS = 5000;

  function inv() { return globalThis.inventory || {}; }
  const button = column.button;
  function select(id, label, value, options, action, disabled = false) {
    return inv().selectField({ id, label, ariaLabel: label, tooltip: label, value, options, disabled, dataset: { 'project-input': action } });
  }
  function textInput(id, label, value, max, action, disabled = false) {
    return globalThis.inventoryTextField({ id, label, value, ariaLabel: label, placeholder: label, maxLength: max, disabled, dataset: { 'project-input': action } });
  }
  function row(name, fact, actions, extra = '') {
    return '<li class="team-set-person"><div class="team-set-person__who"><span class="team-set-person__name" dir="auto">' + escapeHtml(name) + '</span>'
      + (fact ? '<span class="team-set-person__fact" dir="auto">' + escapeHtml(fact) + '</span>' : '') + '</div><div class="team-set-person__acts">' + actions + '</div>' + extra + '</li>';
  }

  // What a rule lets Jenny do, in words.
  const toolText = (tool) => (tool === 'write_file' ? jt('team.rules.toolWrite', 'Adding or replacing files') : jt('team.rules.toolEdit', 'Editing files'));

  // The same words inside a sentence; any other tool id is left as it is.
  const toolPhrase = (tool) => (tool === 'write_file' ? jt('team.rules.phraseWrite', 'adding or replacing files') : tool === 'edit_file' ? jt('team.rules.phraseEdit', 'editing files') : tool);

  // How a receipt names its call: a tool this client has no words for is never shown by its id.
  const toolHead = (tool) => (!tool ? '' : tool === 'write_file' || tool === 'edit_file' ? toolText(tool)
    : tool === 'run_command' ? jt('team.rules.toolRun', 'Running a command') : jt('team.rules.toolOther', 'Using a tool'));

  // "anywhere in this project" or "in {folder} only".
  function whereText(folder) {
    return folder ? jt('team.rules.inFolder', 'in {folder} only', { folder: column.clean(folder, FOLDER_MAX) }) : jt('team.rules.anywhere', 'anywhere in this project');
  }

  // The form's tool and place as main checks them: { ok, tool, folder } or { ok: false, reason }.
  function checkedWhere(form) {
    const tool = TOOLS.includes(form.tool) ? form.tool : TOOLS[0];
    if (form.where !== 'folder') return { ok: true, tool, folder: null };
    const checked = column.checkFolder(form.folder);
    return checked.ok ? { ok: true, tool, folder: checked.folder } : checked;
  }

  function createRules({ teamId, projectId, call, isAdmin, nameOf, conversationTitle, timeText, errorText, onChange }) {
    let data = null; // the last good answer
    let error = '';
    let note = '';
    let reading = null;
    let again = false;
    let form = null; // { kind: 'add' | 'change' | 'decline', request_seq?, tool, where, folder, reason }
    let undo = null; // C19: the rule just removed, { tool, folder, at (its place), seq, sig (the list after it, once read) }, until the list changes again
    const busy = new Set();
    let disposed = false;
    let modalSig = '';
    let lastTrigger = null;
    let inNotify = false;
    const ids = { team_id: teamId, project_id: projectId };
    const paused = () => Boolean(data && (data.paused === 'file_tools' || data.paused === 'second_eyes'));
    const secondEyes = () => Boolean(data && data.paused === 'second_eyes');
    const formKey = () => (form ? form.kind + ':' + (form.request_seq || 0) : '');
    const requestOf = (seq) => (data && seq ? data.requests.find((r) => r.request_seq === seq && r.state === 'open') || null : null);
    const noteHtml = (text) => (text ? '<p class="team-set-note" role="status">' + escapeHtml(text) + '</p>' : '');
    // A section button: while paused it is disabled with the reason as its title.
    const pausable = (action, label, opts = {}) => button(action, label, paused() ? { ...opts, disabled: true,
      title: secondEyes() ? jt('team.rules.pausedSecondEyesTitle', 'Paused while Second Eyes is on') : jt('team.rules.pausedTitle', 'Paused while project files are on') } : opts);

    function prune() {
      if (!form) return;
      if (disposed || !isAdmin() || paused()) { form = null; return; }
      if (busy.has(formKey())) return;
      if (form.kind === 'add' && data && data.rules.length >= 32) form = null;
      else if (form.kind !== 'add' && !requestOf(form.request_seq)) form = null;
    }

    function modalEntry() {
      if (!form) return null;
      const locked = busy.has(formKey());
      const cancel = jt('team.projects.cancel', 'Cancel');
      if (form.kind === 'decline') {
        const req = requestOf(form.request_seq);
        const asker = req ? nameOf(req.asker_member_id) : '';
        const bodyHtml = '<div class="team-modal-form">' + textInput('teamRuleReason', jt('team.rules.reason', 'Reason'), form.reason, REASON_MAX, 'reason', locked) + noteHtml(note) + '</div>';
        return { sig: ['decline', form.request_seq, asker, locked, note].join('\0'), trigger: { kind: 'decline', seq: form.request_seq }, spec: { key: 'decline:' + form.request_seq,
          tone: 'danger', initialFocus: 'field', submitAction: 'decline',
          title: jt('team.rules.declineGo', 'Decline'),
          summary: jt('team.rules.declineHeading', 'Tell {name} why. They see this in the conversation where they asked.', { name: asker }),
          bodyHtml, actions: [{ id: 'cancel', label: cancel, disabled: locked }, { id: 'decline', label: jt('team.rules.declineGo', 'Decline'), variant: 'primary', disabled: locked }] } };
      }
      const fields = select('teamRuleTool', jt('team.rules.tool', 'Tool'), form.tool, TOOLS.map((tool) => ({ value: tool, label: toolText(tool) })), 'tool', locked)
        + select('teamRuleWhere', jt('team.rules.where', 'Where'), form.where, [{ value: 'any', label: jt('team.rules.whereAny', 'Anywhere in this project') },
          { value: 'folder', label: jt('team.rules.whereFolder', 'Only in a folder') }], 'where', locked)
        + (form.where === 'folder' ? textInput('teamRuleFolder', jt('team.rules.folder', 'Folder'), form.folder, FOLDER_MAX, 'folder', locked) : '');
      const bodyHtml = '<div class="team-modal-form">' + fields + noteHtml(note) + '</div>';
      if (form.kind === 'add') {
        return { sig: ['add', form.tool, form.where, locked, note].join('\0'), trigger: { kind: 'add', seq: 0 }, spec: { key: 'add', submitAction: 'add',
          title: jt('team.rules.add', 'Add a rule'), summary: jt('team.rules.addHeading', 'Always allow in this project:'), bodyHtml,
          actions: [{ id: 'cancel', label: cancel, disabled: locked }, { id: 'add', label: jt('team.rules.addGo', 'Add rule'), variant: 'primary', disabled: locked }] } };
      }
      const req = requestOf(form.request_seq);
      const asker = req ? nameOf(req.asker_member_id) : '';
      return { sig: ['change', form.request_seq, form.tool, form.where, asker, locked, note].join('\0'), trigger: { kind: 'change', seq: form.request_seq }, spec: { key: 'change:' + form.request_seq,
        submitAction: 'change', title: jt('team.rules.changeHeading', 'Allow {name}’s request as:', { name: asker }), bodyHtml,
        actions: [{ id: 'cancel', label: cancel, disabled: locked }, { id: 'change', label: jt('team.rules.allow', 'Allow'), variant: 'primary', disabled: locked }] } };
    }

    function restoreFocus() {
      const prev = lastTrigger;
      lastTrigger = null;
      const doc = globalThis.document;
      if (!prev || !doc || disposed) return null;
      const scope = '[data-team-project-section="rules"] ';
      const line = doc.getElementById(setRows.toggleId('rules'));
      if (line && line.getAttribute('aria-expanded') !== 'true') {
        const again = doc.querySelector('[data-project-action="rule-' + prev.kind + '"][data-request-seq="' + prev.seq + '"]:not([disabled])');
        return again || line;
      }
      if (prev.kind !== 'add') {
        const same = doc.querySelector('[data-project-action="rule-' + prev.kind + '"][data-request-seq="' + prev.seq + '"]:not([disabled])');
        if (same) return same;
      }
      const add = doc.querySelector(scope + '[data-project-action="rule-add"]:not([disabled])');
      if (add) return add;
      const heading = doc.querySelector(scope + '> h4');
      if (heading) { heading.setAttribute('tabindex', '-1'); return heading; }
      return null;
    }

    const modal = teamModal().createModalHost({
      id: 'team-project-rules-modal',
      doc: () => globalThis.document,
      canClose: () => !form || !busy.has(formKey()),
      onAction(actionId) {
        if (!form || actionId !== form.kind) return;
        prune();
        if (!form) { notify(); return; }
        if (actionId === 'decline') {
          const reason = column.checkReason(form.reason);
          if (!reason.ok) { note = errorText({ reason: reason.reason }); syncModal(); return; }
          void run('decline:' + form.request_seq, 'projectRuleAnswer', { request_seq: form.request_seq, outcome: 'decline', reason: reason.reason }, () => { form = null; });
          return;
        }
        const where = checkedWhere(form);
        if (!where.ok) { note = errorText({ reason: where.reason }); syncModal(); return; }
        const done = () => { form = null; };
        if (actionId === 'add') void run('add:0', 'projectRuleAdd', { tool_name: where.tool, folder: where.folder }, done);
        else void run('change:' + form.request_seq, 'projectRuleAnswer', { request_seq: form.request_seq, outcome: 'change', tool_name: where.tool, ...(where.folder ? { folder: where.folder } : {}) }, done);
      },
      onClose() { form = null; note = ''; modalSig = ''; notify(); },
      onInput: (event) => onInput(event.target),
      onChange: (event) => onSelect(event.target),
      restoreFocus,
    });

    function syncModal() {
      if (disposed) return;
      prune();
      const entry = modalEntry();
      if (!entry) { modalSig = ''; if (modal.isOpen()) modal.sync(null); return; }
      if (modal.isOpen() && entry.sig === modalSig) return;
      lastTrigger = entry.trigger;
      modalSig = entry.sig;
      modal.open(entry.spec);
    }

    function notify() {
      if (disposed) return;
      prune();
      inNotify = true;
      try { onChange(); } finally { inNotify = false; }
      syncModal();
    }

    function read() {
      if (disposed) return null;
      if (reading) { again = true; return reading; }
      reading = call('projectRules', ids).then((answer) => {
        reading = null;
        if (disposed) return;
        if (answer.ok) { data = answer; error = ''; prune(); settleUndo(); } else error = errorText(answer.error);
        if (again) { again = false; void read(); }
        notify();
      });
      return reading;
    }

    function settleUndo() {
      if (!undo) return;
      const sig = data.rules.map((r) => r.rule_seq).join();
      if (undo.sig === null) { if (!data.rules.some((r) => r.rule_seq === undo.seq)) undo.sig = sig; } else if (undo.sig !== sig) undo = null;
    }

    async function run(key, method, payload, after) {
      if (busy.has(key) || disposed) return null;
      busy.add(key);
      note = '';
      notify();
      const answer = await call(method, { ...ids, ...payload });
      if (disposed) return answer;
      busy.delete(key);
      if (answer.ok) { if (after) after(answer); void read(); } else note = errorText(answer.error);
      notify();
      return answer;
    }

    function requestRow(request) {
      const asker = nameOf(request.asker_member_id);
      const seq = String(request.request_seq);
      const from = conversationTitle(request.session_id);
      const fact = from
        ? jt('team.rules.askedFrom', 'From “{conversation}” · {time}', { conversation: column.clean(from), time: timeText(request.asked_at) }) : timeText(request.asked_at);
      const acts = pausable('rule-allow', jt('team.rules.allow', 'Allow'), { variant: 'primary', title: jt('team.rules.allowTitle', 'Always allow {tool} anywhere in this project, as {name} asked', { tool: request.tool_name, name: asker }),
        disabled: busy.has('allow:' + seq), dataset: { 'request-seq': seq } })
        + pausable('rule-change', jt('team.rules.oneFolder', 'Only one folder…'), { title: jt('team.rules.changeTitle', 'Allow it narrower: another tool, or one folder'), dataset: { 'request-seq': seq } })
        + pausable('rule-decline', jt('team.rules.no', 'No…'), { title: jt('team.rules.declineTitle', 'Say no, with a reason {name} sees', { name: asker }), dataset: { 'request-seq': seq } });
      const ask = request.tool_name === 'write_file' ? jt('team.rules.askWrite', '{name} asks: let Jenny add or replace files here without asking each time.', { name: asker })
        : jt('team.rules.askEdit', '{name} asks: let Jenny edit files here without asking each time.', { name: asker });
      return '<li class="team-ask"><div class="team-ask__what"><span dir="auto">' + escapeHtml(ask) + '</span><span class="team-ask__fact" dir="auto">' + escapeHtml(fact) + '</span></div><div class="team-ask__acts">' + acts + '</div></li>';
    }

    function ruleRow(rule, admin) {
      // Row 222: a rule set before rules could answer a write allows nothing until a project admin confirms it.
      const waits = rule.confirmed_at === null;
      const fact = jt('team.rules.ruleFact', '{where} · set by {name}', { where: whereText(rule.folder), name: nameOf(rule.set_by) })
        + (waits ? ' · ' + jt('team.rules.unconfirmed', 'not in use until a project admin confirms it') : '');
      const confirm = admin && waits ? pausable('rule-confirm', jt('team.rules.confirm', 'Confirm'), { variant: 'primary', title: jt('team.rules.confirmTitle', 'Always allow {tool} {where} from now on', { tool: rule.tool_name, where: whereText(rule.folder) }),
        disabled: busy.has('confirm:' + rule.rule_seq), dataset: { 'rule-seq': String(rule.rule_seq) } }) : '';
      const remove = admin ? pausable('rule-remove', jt('team.rules.remove', 'Remove'), { title: jt('team.rules.removeTitle', 'Stop always allowing {tool} {where}', { tool: rule.tool_name, where: whereText(rule.folder) }),
        disabled: busy.has('remove:' + rule.rule_seq), dataset: { 'rule-seq': String(rule.rule_seq) } }) : '';
      return row(toolText(rule.tool_name), fact, confirm + remove);
    }

    // The requests an admin must answer, at the top of the page; '' for anyone else.
    function waitingHtml() {
      const open = data && isAdmin() ? data.requests.filter((request) => request.state === 'open') : [];
      return open.length ? '<section data-team-project-section="asks"><ul class="team-asks" aria-label="' + escapeHtml(jt('team.rules.waitingLabel', 'Waiting for an admin')) + '">' + open.map(requestRow).join('') + '</ul>' + (form ? '' : noteHtml(note)) + '</section>' : '';
    }

    function nowText() {
      if (paused()) return secondEyes() ? jt('team.rules.nowSecondEyes', 'Paused: every change needs a second person') : jt('team.rules.nowPaused', 'Paused: every change asks a person');
      const used = data.rules.filter((rule) => rule.confirmed_at !== null).map((rule) => jt('team.rules.nowRule', '{what} {where}', { what: toolText(rule.tool_name), where: whereText(rule.folder) }));
      if (used.length > 2) return used[0] + ' · ' + jt('team.setRow.more', '{count} more', { count: used.length - 1 });
      return used.length ? used.join(' · ') : jt('team.rules.nowNone', 'Nothing. A person allows every change');
    }

    function rowsOf() {
      prune();
      if (!inNotify && modal.isOpen() && !form) Promise.resolve().then(() => { if (!disposed) syncModal(); });
      if (!data) return error ? { rules: { now: error } } : {};
      const admin = isAdmin();
      const { rules } = data;
      const count = jtn('team.rules.count', rules.length, {}, '{count} rule', '{count} rules');
      const copy = jt('team.rules.copy', 'Changes Jenny may make in this project without asking, for everyone’s turns.')
        + (admin ? '' : ' ' + jt('team.rules.copyAsk', 'Project admins set these; you can ask for one from an approval.'));
      const listed = rules.map((rule) => ruleRow(rule, admin));
      if (undo && admin) listed.splice(Math.min(undo.at, listed.length), 0, row(jt('team.rules.removed', 'Rule removed.'), '',
        pausable('rule-undo', jt('team.rules.undo', 'Undo'), { title: jt('team.rules.undoTitle', 'Always allow {tool} {where} again', { tool: undo.tool, where: whereText(undo.folder) }), disabled: busy.has('undo') })));
      const rows = listed.join('');
      const add = admin ? '<div class="team-page__acts">' + pausable('rule-add', jt('team.rules.add', 'Add a rule'), { title: jt('team.rules.addTitle', 'Always allow a file tool in this project, for everyone’s turns'), disabled: rules.length >= 32 }) + '</div>' : '';
      const notes = [error, form ? '' : note].map(noteHtml).join('');
      return { rules: { now: nowText(), may: admin, body: '<section data-team-project-section="rules"><h4 class="team-sec-quiet">' + escapeHtml(jt('team.rules.heading', 'Always allowed')) + ' <span class="team-set-count">' + escapeHtml(count) + '</span></h4>'
        + '<p class="team-page__fact">' + escapeHtml(copy) + '</p>'
        + (paused() ? '<p class="team-page__fact">' + escapeHtml(secondEyes() ? jt('team.rules.pausedSecondEyes', 'Paused while Second Eyes is on: every change Jenny makes needs a second person, whatever these rules say.')
          : jt('team.rules.paused', 'Paused while project files are on: every change Jenny makes asks a person, whatever these rules say. The host’s owner turns project files on and off in Settings, Team.')) + '</p>' : '')
        + (rows ? '<ul class="team-set-list' + (paused() ? ' team-set-list--paused" aria-disabled="true' : '') + '">' + rows + '</ul>' : '') + add + notes + '</section>' } };
    }

    function openForm(kind, seq) {
      if (!isAdmin() || paused()) return;
      if (kind === 'add' && data && data.rules.length >= 32) return;
      const request = seq ? requestOf(seq) : null;
      if (kind !== 'add' && !request) return;
      form = { kind, request_seq: seq || 0, tool: request ? request.tool_name : TOOLS[0], where: kind === 'change' ? 'folder' : 'any', folder: '', reason: '' };
      note = '';
      notify();
    }

    function onClick(target) {
      const action = target.dataset.projectAction;
      const seq = Number(target.dataset.requestSeq) || 0;
      if (paused() && action && action.startsWith('rule-')) return true; // paused: the buttons are disabled, and nothing runs
      switch (action) {
        case 'rule-allow': void run('allow:' + seq, 'projectRuleAnswer', { request_seq: seq, outcome: 'allow' }); return true;
        case 'rule-change': openForm('change', seq); return true;
        case 'rule-decline': openForm('decline', seq); return true;
        case 'rule-add': openForm('add', 0); return true;
        case 'rule-remove': {
          const gone = data ? data.rules.find((r) => String(r.rule_seq) === target.dataset.ruleSeq) : null;
          const at = gone ? data.rules.indexOf(gone) : 0;
          // A rule that waited is not offered back: setting it again would put it in use, which is Confirm's job.
          const after = gone && gone.confirmed_at !== null ? () => { undo = { tool: gone.tool_name, folder: gone.folder || null, at, seq: gone.rule_seq, sig: null }; } : undefined;
          void run('remove:' + target.dataset.ruleSeq, 'projectRuleRemove', { rule_seq: Number(target.dataset.ruleSeq) }, after);
          return true;
        }
        case 'rule-confirm': { // the same rule set again: the host takes that as its confirmation
          const held = data ? data.rules.find((r) => String(r.rule_seq) === target.dataset.ruleSeq && r.confirmed_at === null) : null;
          if (held) void run('confirm:' + held.rule_seq, 'projectRuleAdd', { tool_name: held.tool_name, folder: held.folder || null });
          return true;
        }
        case 'rule-undo': if (undo) void run('undo', 'projectRuleAdd', { tool_name: undo.tool, folder: undo.folder }, () => { undo = null; }); return true;
        default: return false;
      }
    }

    // Typing is kept without a redraw; a select's change redraws (the folder field comes and goes).
    function onInput(target) {
      const key = target && target.dataset ? target.dataset.projectInput : '';
      if (!form || !['folder', 'reason'].includes(key)) return false;
      form[key] = target.value;
      return true;
    }
    function onSelect(target) {
      const key = target && target.dataset ? target.dataset.projectInput : '';
      if (!form || !['tool', 'where'].includes(key)) return false;
      form[key] = target.value;
      syncModal();
      return true;
    }

    void read();
    return { rows: rowsOf, waitingHtml, onClick, onInput, onSelect, refresh: read, sync: syncModal,
      dispose() { disposed = true; form = null; undo = null; busy.clear(); modalSig = ''; modal.dispose(); } };
  }

  function createPausedWatch({ read, clock, live, redraw }) {
    let state = null; // true: paused; false: not; null: not read yet, or the last read failed
    let at = -Infinity;
    let reading = false;
    function check() {
      if (reading || !live() || clock() - at < (state === null ? RETRY_MS : RECHECK_MS)) return;
      reading = true;
      at = clock();
      const done = (next) => {
        reading = false;
        if (!live()) return;
        const changed = (state !== false) !== (next !== false);
        state = next;
        if (changed) redraw();
      };
      Promise.resolve().then(read).then((answer) => done(answer && answer.ok ? Boolean(answer.paused) : null), () => done(null));
    }
    return { paused: () => state !== false, check };
  }

  return { createRules, createPausedWatch, toolPhrase, toolHead };
});
