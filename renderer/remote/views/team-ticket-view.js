'use strict';

// One team ticket on a phone with Full control (row 277, G22): its fields, text, chats, files and activity, a comment
// field at the foot, and Follow and Delete under More. Every change is made on the revision last read, and Jenny's
// suggestion is applied only by a tap. Ticket text is untrusted: it goes in as text or through the phone's Markdown.
const { el, button, setText } = require('../remote-dom');
const { openSheet } = require('../remote-overlay');
const {
  card, cardRow, statusLine, pad, roundButton, subhead,
} = require('../remote-places');
const { showToast } = require('../remote-toast');
const { renderMarkdown } = require('../remote-markdown');
const {
  createRunScreen, runProblem, confirmSheet, actionRow, addNote, grey,
} = require('./run-parts');
const { buildComposer } = require('./team-room-composer');
const { keptWhileSignedIn } = require('./chat-find-message');
const {
  ticketWords, stateWord, dateText, dayText, readerReason, fieldRows, openState, openWho, openLabel, openDay, openTicketEditor,
} = require('./team-ticket-sheets');

const COMMENT_MAX = 4000;
const UNDO_MS = 6000;

const at = ({ team_id: teamId, project_id: projectId, number }) => ({ team_id: teamId, project_id: projectId, number });

function markdown(doc, jt, text) {
  const node = el(doc, 'div', { className: 'rp-md' });
  node.appendChild(renderMarkdown(doc, text, { jt }));
  return node;
}

// A change in words; a kind this page does not know still says that something changed.
function eventText(entry, jt) {
  const name = entry.by || jt('remote.pwa.team.jenny', 'Jenny');
  const { kind, to } = entry;
  if (kind === 'created') return jt('remote.pwa.ticket.eventCreated', '{name} made this', { name });
  if (kind === 'state' && stateWord(to, jt)) return jt('remote.pwa.ticket.eventMoved', '{name} moved it to {state}', { name, state: stateWord(to, jt) });
  if (kind === 'assignee') {
    if (!to) return jt('remote.pwa.ticket.eventUnassigned', '{name} took it off its owner', { name });
    return to === entry.by ? jt('remote.pwa.ticket.eventTook', '{name} took it', { name })
      : jt('remote.pwa.ticket.eventGave', '{name} gave it to {other}', { name, other: to });
  }
  if (kind === 'label') {
    return to ? jt('remote.pwa.ticket.eventLabel', '{name} labelled it {label}', { name, label: to })
      : jt('remote.pwa.ticket.eventNoLabel', '{name} removed the label', { name });
  }
  if (kind === 'due') {
    return to ? jt('remote.pwa.ticket.eventDue', '{name} set the due date to {date}', { name, date: dayText(to) })
      : jt('remote.pwa.ticket.eventNoDue', '{name} removed the due date', { name });
  }
  if (kind === 'title') return jt('remote.pwa.ticket.eventTitle', '{name} changed the title', { name });
  if (kind === 'text') return jt('remote.pwa.ticket.eventText', '{name} changed the description', { name });
  if (kind === 'chat') return jt('remote.pwa.ticket.eventChat', '{name} started a chat from it', { name });
  if (kind === 'deleted') return jt('remote.pwa.ticket.eventDeleted', '{name} deleted this ticket', { name });
  if (kind === 'restored') return jt('remote.pwa.ticket.eventRestored', '{name} brought it back', { name });
  return jt('remote.pwa.ticket.eventUnknown', '{name} changed this ticket', { name });
}

function entryNode(doc, jt, entry) {
  if (entry.kind !== 'comment') return el(doc, 'p', { className: 'rp-note rp-ticket__pad rp-ticket__event', text: eventText(entry, jt) });
  const head = [
    entry.by || jt('remote.pwa.team.jenny', 'Jenny'),
    dateText(new Date(entry.at || NaN)),
    entry.edited ? jt('remote.pwa.ticket.edited', 'edited') : '',
  ].filter(Boolean).join(' · ');
  return el(doc, 'div', { className: 'rp-ticket__pad rp-ticket__comment' }, [
    el(doc, 'p', { className: 'rp-ticket__who', text: head }),
    entry.gone ? el(doc, 'p', { className: 'rp-note', text: jt('remote.pwa.ticket.gone', 'Deleted') }) : markdown(doc, jt, entry.text),
  ]);
}

function createTeamTicketView(deps) {
  const {
    transport, nav, jt, env = {},
  } = deps;
  const words = ticketWords(jt);
  // A comment that was typed and not sent, by its ticket.
  const unsent = keptWhileSignedIn(deps.state, 'ticket-comments', () => new Map());
  // What the last drawing was made with; null until the ticket has been read.
  let screen = null;
  let composer = null;
  let more = null;
  let inner = null;

  const readOnly = () => screen.params().can_write === false;

  // One change on the revision last read.
  const update = async (fields, line) => (await screen.send('team.ticket.update', {
    ...at(screen.params()), revision: screen.data().ticket.revision, ...fields,
  }, { line, whole: true })) !== null;

  const picker = (open, name, current, extra = {}) => () => open(screen.host(), {
    jt, current, pick: (value, line) => update({ [name]: value }, line), ...extra,
  });

  function fields(doc, ticket) {
    const params = screen.params();
    const state = cardRow(doc, {
      iconName: 'check', label: jt('remote.pwa.ticket.state', 'State'), value: stateWord(ticket.state, jt), data: { key: 'field-state' },
    });
    state.addEventListener('click', picker(openState, 'state', ticket.state));
    const rows = [state, ...fieldRows(doc, jt, {
      who: ticket.assignee_name,
      label: ticket.label,
      due: ticket.due,
      onWho: picker(openWho, 'assignee', ticket.assignee || null, {
        members: () => transport.command('team.project.members', { team_id: params.team_id, project_id: params.project_id }),
      }),
      onLabel: picker(openLabel, 'label', ticket.label || null, {
        labels: async () => (await transport.command('team.tickets.list', { team_id: params.team_id, project_id: params.project_id, group: 'open' })).labels,
      }),
      onDue: picker(openDay, 'due', ticket.due || null),
    })];
    for (const row of rows) grey(row, readOnly());
    return [card(doc, rows), readOnly() ? el(doc, 'p', { className: 'rp-hint', text: readerReason(jt) }) : null];
  }

  function suggestion(doc, { id, state, because }) {
    const answer = (key, label, accept, variant) => {
      const node = button(doc, {
        id: key, variant, label, disabled: readOnly(), dataset: { key },
      });
      node.addEventListener('click', () => {
        void screen.once('decide', () => screen.send('team.ticket.decide', {
          team_id: screen.params().team_id, project_id: screen.params().project_id, suggestion_id: id, accept,
        }), node);
      });
      return node;
    };
    return card(doc, [el(doc, 'div', { className: 'rp-ticket__suggest' }, [pad(doc, [
      el(doc, 'p', { text: jt('remote.pwa.ticket.suggests', 'Jenny suggests: {state}', { state: stateWord(state, jt) }) }),
      because ? el(doc, 'p', { className: 'rp-note', text: because }) : null,
      answer('accept', jt('remote.pwa.ticket.accept', 'Accept'), true, 'primary'),
      answer('dismiss', jt('remote.pwa.ticket.dismiss', 'Dismiss'), false, 'ghost'),
    ])])]);
  }

  function editRow(doc, ticket) {
    const row = actionRow(doc, {
      iconName: 'pen',
      label: jt('remote.pwa.ticket.edit', 'Edit'),
      key: 'edit',
      onTap: () => openTicketEditor(screen.host(), {
        jt,
        title: jt('remote.pwa.ticket.editTitle', 'Edit #{number}', { number: ticket.number }),
        before: { title: ticket.title, text: ticket.text },
        save: update,
      }),
    });
    grey(row, readOnly());
    return card(doc, [row]);
  }

  function chats(doc, ticket) {
    if (!ticket.chats.length) return [];
    const params = screen.params();
    return [subhead(doc, jt('remote.pwa.ticket.chats', 'Chats')), card(doc, ticket.chats.map((chat) => {
      const row = cardRow(doc, {
        iconName: 'chat', label: chat.title || jt('remote.pwa.ticket.untitled', 'Untitled conversation'), data: { key: `chat:${chat.session_id}` },
      });
      row.addEventListener('click', () => nav.go('team-room', {
        team_id: params.team_id,
        can_write: params.can_write !== false,
        kind: 'project',
        project_id: params.project_id,
        session_id: chat.session_id,
        name: chat.title,
        backTo: { route: 'team-ticket', params },
      }));
      return row;
    }))];
  }

  function draw(doc, { ticket }, made) {
    screen = made;
    more.disabled = false;
    composer.node.hidden = false;
    const older = ticket.more ? el(doc, 'p', { className: 'rp-note rp-ticket__pad', text: jt('remote.pwa.ticket.older', 'Older entries are on your PC.') }) : null;
    return [
      el(doc, 'h2', { className: 'rp-ticket__title', text: ticket.title }),
      ...fields(doc, ticket),
      ticket.suggestion ? suggestion(doc, ticket.suggestion) : null,
      ticket.text ? el(doc, 'div', { className: 'rp-ticket__pad' }, [markdown(doc, jt, ticket.text)]) : null,
      editRow(doc, ticket),
      ...chats(doc, ticket),
      ...(ticket.files.length ? [subhead(doc, jt('remote.pwa.ticket.files', 'Files')),
        ...ticket.files.map((path) => el(doc, 'p', { className: 'rp-path rp-ticket__pad rp-ticket__files', text: path }))] : []),
      ...(ticket.activity.length || older ? [subhead(doc, jt('remote.pwa.ticket.activity', 'Activity')), older,
        ...ticket.activity.map((entry) => entryNode(doc, jt, entry))] : []),
    ];
  }

  // Said on the list, which reads again if the person is still there when it is back.
  function offerUndo(doc, params) {
    const landed = nav.place();
    showToast(doc, jt('remote.pwa.ticket.deletedToast', 'Deleted #{number}.', { number: params.number }), {
      ms: UNDO_MS,
      action: {
        label: jt('remote.pwa.manage.undo', 'Undo'),
        onPick: () => {
          void transport.command('team.ticket.restore', at(params)).then(
            () => { if (nav.place() === landed && params.backTo) nav.go(params.backTo.route, params.backTo.params); },
            (error) => showToast(doc, runProblem(error, jt, words)),
          );
        },
      },
    });
  }

  function deleteSheet() {
    const doc = screen.host().ownerDocument;
    const params = screen.params();
    confirmSheet(screen, {
      title: jt('remote.pwa.manage.deleteTitle', 'Delete {title}?', { title: `#${params.number}` }),
      note: jt('remote.pwa.ticket.deleteNote', 'It can be put back for a while.'),
      yes: jt('remote.pwa.manage.delete', 'Delete'),
      no: jt('remote.pwa.manage.keep', 'Keep it'),
      keys: ['confirm-delete', 'keep'],
      run: async (line) => {
        setText(line, '');
        try {
          return await transport.command('team.ticket.delete', { ...at(params), revision: screen.data().ticket.revision });
        } catch (error) {
          // Deleting is a project admin's, which this page is not told; the host's refusal is where it is learned.
          setText(line, runProblem(error, jt, { ...words, team_refused: () => jt('remote.pwa.ticket.adminOnly', 'Only a project admin can delete a ticket.') }));
          if (error?.reason === 'stale_approval' || error?.reason === 'not_found') await screen.reload();
          return null;
        }
      },
      done: () => {
        nav.back();
        offerUndo(doc, params);
      },
    });
  }

  function moreSheet() {
    const host = screen.host();
    const doc = host.ownerDocument;
    const { following } = screen.data().ticket;
    const line = statusLine(doc);
    let sheet = null;
    const follow = actionRow(doc, {
      iconName: 'bell',
      label: following ? jt('remote.pwa.ticket.stopFollowing', 'Stop following') : jt('remote.pwa.ticket.follow', 'Follow'),
      key: 'follow',
      onTap: () => {
        void screen.once('follow', async () => {
          if (await screen.send('team.ticket.follow', { ...at(screen.params()), on: !following }, { line })) sheet.close();
        }, follow);
      },
    });
    const remove = actionRow(doc, {
      iconName: 'trash', label: jt('remote.pwa.manage.delete', 'Delete'), key: 'delete', onTap: () => { sheet.close(); deleteSheet(); },
    });
    if (readOnly()) {
      grey(remove, true);
      addNote(doc, remove, readerReason(jt));
    }
    sheet = openSheet(doc, host, { title: `#${screen.params().number}`, children: [card(doc, [follow, remove]), pad(doc, [line])] });
  }

  async function sendComment() {
    const text = composer.control.value.trim();
    if (!text || !screen) return;
    const own = composer;
    const place = JSON.stringify(at(screen.params()));
    await screen.once('comment', async () => {
      const revision = own.revision();
      setText(own.problem, '');
      try {
        screen.take(await transport.command('team.ticket.comment', { ...at(screen.params()), text }));
        // Only what was sent is cleared, never what was typed since.
        if (own.revision() === revision) {
          unsent.delete(place);
          own.clear();
          own.send.disabled = true;
        }
      } catch (error) {
        setText(own.problem, runProblem(error, jt, words));
      }
    }, own.send);
  }

  function buildFoot(doc, place) {
    const add = jt('remote.pwa.ticket.addComment', 'Add a comment');
    const made = buildComposer(doc, jt, add, {
      onInput: () => {
        const text = made.control.value;
        if (text) unsent.set(place, text); else unsent.delete(place);
        made.send.disabled = !text.trim();
      },
      onSubmit: () => { void sendComment(); },
    });
    made.control.setAttribute('aria-label', add);
    made.control.setAttribute('maxlength', String(COMMENT_MAX));
    made.control.setAttribute('data-key', 'comment');
    made.send.setAttribute('data-key', 'send-comment');
    if (unsent.has(place)) made.setText(unsent.get(place));
    made.send.disabled = !made.control.value.trim();
    made.send.addEventListener('click', () => { void sendComment(); });
    made.node.hidden = true;
    return made;
  }

  return Object.freeze({
    mount(container, params = {}) {
      const doc = container.ownerDocument;
      more = roundButton(doc, 'more', jt('remote.pwa.ticket.more', 'More'), { id: 'ticket-more', key: 'ticket-more', disabled: true });
      more.addEventListener('click', moreSheet);
      nav.setHeader({ title: `#${params.number}`, sub: params.name || '', trailing: more });
      composer = buildFoot(doc, JSON.stringify(at(params)));
      inner = createRunScreen({
        operation: 'team.ticket.get', paramsOf: at, draw, wordsOf: () => words,
      })(deps);
      inner.mount(container, params);
      container.append(composer.node);
    },
    unmount() { inner?.unmount(); },
  });
}

module.exports = { createTeamTicketView };
