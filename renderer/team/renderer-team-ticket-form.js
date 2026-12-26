/* The ticket forms (row 272, slice S2), in the Team tab's shared modal: New ticket (or "Make a ticket" from a source),
 * Edit (the title and the description) and New label. A refusal is said in the form and what was typed stays.
 *
 * `openNew` takes the projects offered (a picker appears when there are several), values to fill in and a `source`, so a
 * message's "Make a ticket..." and a draft's Add can open the same form (`create`: what a draft's Add sends instead). `noLink`: the
 * message is in a direct conversation, so the form says that the ticket has no link to it. Host names are escaped by the primitives. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../../shared/string-utils'), require('./renderer-team-modal'), require('./renderer-team-tickets-data'));
    return;
  }
  root.rendererTeamTicketForm = factory(root.stringUtils, root.rendererTeamModal, root.rendererTeamTicketsData);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (strings, modalModule, data) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const { escapeHtml } = strings;
  const inv = () => globalThis.inventory || {};
  const textField = (options) => globalThis.inventoryTextField(options);
  const canHold = (role) => ['writer', 'admin', 'owner'].includes(role);

  function createForm({ doc, call, errorText }) {
    let d = null; // the open form's values
    let disposed = false;
    const note = () => (d.note ? '<p class="team-set-note" role="status">' + escapeHtml(d.note) + '</p>' : '');
    const cancel = () => ({ id: 'cancel', label: jt('team.tickets.cancel', 'Cancel'), disabled: d.busy });
    const save = (label) => ({ id: 'save', label, variant: 'primary', disabled: d.busy || d.gone === true });
    const titleField = (label) => textField({ id: 'teamTicketTitle', label, value: d.title, maxLength: 120, disabled: d.busy, dataset: { 'tk-form': 'title' } });
    const textArea = (label) => textField({ id: 'teamTicketText', label, value: d.text, multiline: true, rows: 3, maxLength: 8000, disabled: d.busy, dataset: { 'tk-form': 'text' } });

    function newSpec() {
      const select = (id, label, key, value, options) => inv().selectField({ id, label, value, options, disabled: d.busy, dataset: { 'tk-form': key } });
      const project = (d.projects.find((p) => p.id === d.projectId) || d.projects[0]).name;
      const who = [{ value: '', label: jt('team.tickets.nobodyYet', 'Nobody yet') }, ...d.members.filter((m) => canHold(m.role)).map((m) => ({ value: m.member_id,
        label: m.member_id === d.me ? jt('team.tickets.you', '{name} (you)', { name: d.nameOf(m.member_id) }) : d.nameOf(m.member_id) }))];
      const hint = d.noLink ? jt('team.tickets.newHintNoLink', 'Goes to {project}’s tickets. Everyone in the project can see it. It has no link back, because this conversation is private.', { project })
        : d.source ? jt('team.tickets.newHintSource', 'Goes to {project}’s tickets. Everyone in the project can see it, with a link to this message.', { project })
        : jt('team.tickets.newHint', 'Goes to {project}’s tickets. Everyone in the project can see it.', { project });
      return { key: 'new', title: d.source || d.noLink || d.create ? jt('team.tickets.makeTitle', 'Make a ticket') : jt('team.tickets.newTitle', 'New ticket'), initialFocus: '#teamTicketTitle', submitAction: 'save',
        bodyHtml: '<div class="team-modal-form">'
          + (d.projects.length > 1 ? select('teamTicketProject', jt('team.tickets.project', 'Project'), 'project', d.projectId, d.projects.map((p) => ({ value: p.id, label: p.name }))) : '')
          + titleField(jt('team.tickets.what', 'What needs doing')) + textArea(jt('team.tickets.more2', 'More about it'))
          + select('teamTicketHolder', jt('team.tickets.who', 'Who has it'), 'assignee', d.assignee, who)
          + '<p class="tk-why">' + escapeHtml(hint) + '</p>' + note() + '</div>',
        actions: [cancel(), save(jt('team.tickets.add', 'Add ticket'))] };
    }
    function editSpec() {
      return { key: 'edit', title: jt('team.tickets.editTicket', 'Edit ticket #{number}', { number: d.number }), initialFocus: '#teamTicketTitle', submitAction: 'save',
        bodyHtml: '<div class="team-modal-form">' + titleField(jt('team.tickets.titleLabel', 'Title')) + textArea(jt('team.tickets.textLabel', 'Description')) + latestHtml() + note() + '</div>',
        footerLeadHtml: d.conflicted ? inv().actionButton({ label: jt('team.tickets.showLatest', 'Show the latest'), variant: 'secondary', size: 'sm', ariaPressed: d.latest, dataset: { 'tk-latest': 'true' } }) : '',
        actions: [cancel(), save(jt('team.tickets.save', 'Save'))] };
    }
    // After a conflict: the ticket as it is now, beside what was typed (the brief editor's "Show their version").
    function latestHtml() {
      const now = d.conflicted && d.latest ? d.current() : null;
      if (!now) return '';
      return '<div class="team-brief__theirs team-tk-latest" role="region" dir="auto" aria-label="' + escapeHtml(jt('team.tickets.latest', 'The latest ticket')) + '"><strong>' + escapeHtml(now.title) + '</strong>'
        + (now.text ? '\n' + escapeHtml(now.text) : '') + '</div>';
    }
    function labelSpec() {
      return { key: 'label', title: jt('team.tickets.newLabelTitle', 'New label'), initialFocus: '#teamTicketLabelName', submitAction: 'save',
        bodyHtml: '<div class="team-modal-form">' + textField({ id: 'teamTicketLabelName', label: jt('team.tickets.label', 'Label'), value: d.label, maxLength: 24, dataset: { 'tk-form': 'label' } }) + note() + '</div>',
        actions: [cancel(), save(jt('team.tickets.setLabel', 'Set label'))] };
    }
    const SPECS = { new: newSpec, edit: editSpec, label: labelSpec };

    const host = modalModule.createModalHost({
      id: 'team-ticket-form-modal',
      doc,
      canClose: () => !d || !d.busy,
      // Closed without saving: once the modal gave the focus back, `onBack` finds a control rewritten meanwhile.
      onClose() { const back = d?.onBack; d = null; if (back) queueMicrotask(back); },
      onAction(action) { if (action === 'save') void submit(); },
      onClick({ target }) { if (d && target.closest?.('[data-tk-latest]')) { d.latest = !d.latest; draw(); } },
      onInput({ target }) { const key = target.dataset?.tkForm; if (d && key && key !== 'project') d[key] = target.value; },
      onChange({ target }) {
        const key = target.dataset?.tkForm;
        if (!d || !key) return;
        if (key === 'project') { d.projectId = target.value; d.assignee = ''; d.members = []; void readMembers(d); draw(); } else d[key] = target.value;
      },
    });

    function draw() { if (d && !disposed) host.open({ id: 'team-ticket-form-modal', ...SPECS[d.kind]() }); }
    function close() { d = null; host.close({ reason: 'done' }); }

    async function readMembers(form) {
      const projectId = form.projectId;
      const members = await form.membersOf(projectId);
      if (d !== form || form.projectId !== projectId) return;
      form.members = members || [];
      draw();
    }

    async function submit() {
      const form = d;
      if (!form || form.busy || form.gone) return;
      const title = form.title === undefined ? '' : form.title.replace(/\s+/g, ' ').trim();
      if (form.kind === 'label') {
        const label = form.label.replace(/\s+/g, ' ').trim();
        if (!label) { form.note = jt('team.tickets.needLabel', 'Write the label.'); draw(); return; }
        close();
        form.onDone(label);
        return;
      }
      if (!title) { form.note = jt('team.tickets.needTitle', 'Write what needs doing.'); draw(); return; }
      form.busy = true;
      form.note = '';
      draw();
      const text = String(form.text || '').replace(/\r\n?/g, '\n');
      const answer = form.kind === 'edit' ? await form.send({ expected_rev: form.rev, title, text })
        : form.create ? await form.create({ title, text, assignee: form.assignee })
        : await call('ticketCreate', { team_id: form.teamId, project_id: form.projectId, title, text,
          ...(form.assignee ? { assignee: form.assignee } : {}), ...(form.source ? { source: form.source } : {}) });
      if (d !== form) return;
      form.busy = false;
      if (answer.ok) {
        close();
        if (form.onDone) form.onDone(answer.ticket, form.projectId, answer);
        return;
      }
      if (answer.error?.reason === 'team_ticket_conflict' && form.kind === 'edit') {
        // Read again, keep what was typed: the next Save is over the latest.
        await form.reread();
        if (d !== form) return;
        const now = form.current();
        // Deleted meanwhile: what was typed stays to be copied, and nothing more is sent (JB-539).
        if (now) { form.rev = now.rev; form.note = jt('team.tickets.conflictForm', 'Someone changed this ticket just now.'); form.conflicted = true; }
        else { form.gone = true; form.conflicted = false; form.note = jt('team.tickets.gone', 'This ticket was deleted.'); }
      } else form.note = errorText(answer.error);
      draw();
    }

    return {
      openNew({ teamId, projects, prefill = {}, source = null, noLink = false, create = null, me = '', nameOf, membersOf, onDone }) {
        d = { kind: 'new', teamId, projects, projectId: projects[0].id, title: prefill.title || '', text: prefill.text || '', assignee: '', source, noLink, create, me, nameOf, membersOf,
          members: [], onDone, note: '', busy: false };
        draw();
        void readMembers(d);
      },
      openEdit({ ticket, send, current, reread, onDone, onBack }) {
        d = { kind: 'edit', number: ticket.number, rev: ticket.rev, title: ticket.title, text: ticket.text || '', send, current, reread, onDone, onBack, note: '', busy: false };
        draw();
      },
      openLabel({ onDone, onBack }) { d = { kind: 'label', label: '', onDone, onBack, note: '', busy: false }; draw(); },
      dispose() { disposed = true; d = null; host.dispose(); },
    };
  }

  return { createForm };
});
