'use strict';

// The words and sheets of a team ticket (row 277, G22): the states, a day, the editor, and the sheets that choose one
// field. A sheet's `pick(value, line, label)` makes the choice and answers whether it went through; one that did not
// stays open with what was typed.
const { el, button, field } = require('../remote-dom');
const { openSheet } = require('../remote-overlay');
const { card, cardRow, optionRow, statusLine, pad } = require('../remote-places');
const { createOnce, runProblem } = require('./run-parts');
const { teamWords } = require('./team-words');

const TITLE_MAX = 120;
const TEXT_MAX = 8000;
const LABEL_MAX = 24;
const STATES = Object.freeze(['todo', 'doing', 'review', 'done', 'wont']);

const ticketWords = (jt) => ({
  ...teamWords(jt),
  ticket_conflict: () => jt('remote.pwa.ticket.conflict', 'Someone changed this ticket just now. Here is the latest.'),
});

function stateWord(state, jt) {
  if (state === 'todo') return jt('remote.pwa.ticket.todo', 'To do');
  if (state === 'doing') return jt('remote.pwa.ticket.doing', 'Doing');
  if (state === 'review') return jt('remote.pwa.ticket.review', 'In review');
  if (state === 'done') return jt('remote.pwa.ticket.done', 'Done');
  return state === 'wont' ? jt('remote.pwa.ticket.wont', 'Won’t do') : '';
}

function dateText(date) {
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString(globalThis.jennyI18n?.tag?.(), {
    day: 'numeric', month: 'short', ...(date.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }),
  });
}

// A due day is a calendar day, so it is read on this phone's clock and not as an instant.
function dayText(day) {
  const [year, month, date] = String(day).split('-').map(Number);
  return dateText(new Date(year, month - 1, date));
}

const nobodyText = (jt) => jt('remote.pwa.ticket.nobody', 'Nobody');
const noneText = (jt) => jt('remote.pwa.ticket.none', 'None');
const readerReason = (jt) => jt('remote.pwa.ticket.readerReason', 'Only writers can change a ticket. You can comment.');

// The rows of Who, Label and Due, on a ticket and in the editor of a new one.
function fieldRows(doc, jt, {
  who, label, due, onWho, onLabel, onDue,
}) {
  return [
    ['field-who', 'person', jt('remote.pwa.ticket.who', 'Who'), who || nobodyText(jt), onWho],
    ['field-label', 'ticket', jt('remote.pwa.ticket.label', 'Label'), label || noneText(jt), onLabel],
    ['field-due', 'calendar', jt('remote.pwa.ticket.due', 'Due'), due ? dayText(due) : noneText(jt), onDue],
  ].map(([key, iconName, name, value, onTap]) => {
    const row = cardRow(doc, { iconName, label: name, value, data: { key } });
    row.addEventListener('click', onTap);
    return row;
  });
}

// One field's choices: `load()` answers [{ value, label }], `extra(choose)` what stands under them. Tapping the one in use
// closes the sheet and changes nothing.
function openChoices(host, {
  jt, title, current, pick, load, extra = () => [],
}) {
  const doc = host.ownerDocument;
  const once = createOnce();
  const line = statusLine(doc);
  const list = el(doc, 'div', {}, [el(doc, 'p', { className: 'rp-note rp-note--block', text: jt('remote.pwa.chats.loading', 'Loading…') })]);
  let sheet = null;
  let inUse = current;
  const choose = async (value, label, node) => {
    if (value === inUse) { sheet.close(); return; }
    const went = await once('pick', () => pick(value, line, label), node);
    if (went) sheet.close();
    // A refusal may mean it is something else by now, so from here every choice is sent.
    else if (went === false) inUse = undefined;
  };
  sheet = openSheet(doc, host, { title, children: [list, ...extra(choose), pad(doc, [line])] });
  void (async () => {
    try {
      const rows = (await load()).map(({ value, label }) => {
        const node = optionRow(doc, { label, pressed: value === current, data: { key: value === null ? 'pick-none' : `pick:${value}` } });
        node.addEventListener('click', () => { void choose(value, label, node); });
        return node;
      });
      list.replaceChildren(card(doc, rows));
    } catch (error) {
      list.replaceChildren();
      line.textContent = runProblem(error, jt, ticketWords(jt));
    }
  })();
}

function openState(host, { jt, current, pick }) {
  openChoices(host, {
    jt,
    current,
    pick,
    title: jt('remote.pwa.ticket.state', 'State'),
    load: () => STATES.map((value) => ({ value, label: stateWord(value, jt) })),
  });
}

// `members()` answers the project's people as the PC has them; someone without a role in it cannot be given a ticket.
function openWho(host, {
  jt, current, pick, members,
}) {
  openChoices(host, {
    jt,
    current,
    pick,
    title: jt('remote.pwa.ticket.who', 'Who'),
    load: async () => [{ value: null, label: nobodyText(jt) }, ...(await members()).members
      .filter((row) => row.role !== 'none')
      .map((row) => ({ value: row.member_id, label: row.me ? jt('remote.pwa.ticket.you', '{name} (you)', { name: row.name }) : row.name }))],
  });
}

// `labels()` answers the labels the project's tickets have.
function openLabel(host, {
  jt, current, pick, labels,
}) {
  const doc = host.ownerDocument;
  const name = jt('remote.pwa.ticket.newLabel', 'New label');
  openChoices(host, {
    jt,
    current,
    pick,
    title: jt('remote.pwa.ticket.label', 'Label'),
    load: async () => [{ value: null, label: noneText(jt) },
      ...[...new Set([...await labels(), ...(current ? [current] : [])])].map((value) => ({ value, label: value }))],
    extra: (choose) => {
      const input = field(doc, {
        id: 'ticket-label', ariaLabel: name, placeholder: name, maxLength: LABEL_MAX, dataset: { key: 'new-label' },
      });
      const add = button(doc, { id: 'add-label', label: jt('remote.pwa.files.add', 'Add'), disabled: true, dataset: { key: 'add-label' } });
      const submit = () => {
        const value = input.control.value.trim();
        if (value) void choose(value, value, add);
      };
      input.control.addEventListener('input', () => { add.disabled = !input.control.value.trim(); });
      input.control.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' || event.isComposing) return;
        event.preventDefault();
        submit();
      });
      add.addEventListener('click', submit);
      return [pad(doc, [input.root, add])];
    },
  });
}

function openDay(host, { jt, current, pick }) {
  const doc = host.ownerDocument;
  openChoices(host, {
    jt,
    current,
    pick,
    title: jt('remote.pwa.ticket.due', 'Due'),
    load: () => [{ value: null, label: noneText(jt) }],
    extra: (choose) => {
      const input = field(doc, { id: 'ticket-due', label: jt('remote.pwa.ticket.day', 'Day'), value: current || '' });
      input.control.setAttribute('type', 'date');
      input.control.setAttribute('data-key', 'due-day');
      const save = button(doc, {
        id: 'save-day', variant: 'primary', label: jt('remote.pwa.manage.save', 'Save'), disabled: true, dataset: { key: 'save-day' },
      });
      input.control.addEventListener('input', () => { save.disabled = !input.control.value; });
      save.addEventListener('click', () => { void choose(input.control.value, '', save); });
      return [pad(doc, [input.root, save])];
    },
  });
}

// The title and text of a ticket. With `before` it edits one and `save(changes, line)` gets only what differs from how
// the sheet opened; without, it makes one, and `members` and `labels` let who, label and due be chosen first.
function openTicketEditor(host, {
  jt, title, before = null, members, labels, save,
}) {
  const doc = host.ownerDocument;
  const once = createOnce();
  const chosen = { assignee: null, label: null, due: null };
  let who = '';
  const titleName = jt('remote.pwa.ticket.title', 'Title');
  const textName = jt('remote.pwa.ticket.description', 'Description');
  const name = field(doc, {
    id: 'ticket-title', label: titleName, value: before?.title || '', maxLength: TITLE_MAX, dataset: { key: 'ticket-title' },
  });
  const text = field(doc, {
    id: 'ticket-text', label: textName, value: before?.text || '', multiline: true, rows: 6, maxLength: TEXT_MAX, dataset: { key: 'ticket-text' },
  });
  const line = statusLine(doc);
  const send = button(doc, {
    id: 'save-ticket', variant: 'primary', label: jt('remote.pwa.manage.save', 'Save'), dataset: { key: 'save-ticket' },
  });
  const extras = el(doc, 'div');

  function changes() {
    const now = { title: name.control.value.trim(), text: text.control.value };
    const wanted = before
      ? Object.entries(now).filter(([key, value]) => value !== before[key])
      : [...Object.entries(now), ...Object.entries(chosen).filter(([, value]) => value !== null)];
    return Object.fromEntries(wanted);
  }
  const usable = () => name.control.value.trim() !== '' && Object.keys(changes()).length > 0;
  const update = () => { send.disabled = !usable(); };

  const choose = (key, label) => async (value) => {
    chosen[key] = value;
    if (key === 'assignee') who = value === null ? '' : label;
    drawExtras();
    return true;
  };
  const picking = (key, open, more) => () => open(host, {
    jt, current: chosen[key], pick: (value, _line, label) => choose(key, label)(value), ...more,
  });
  function drawExtras() {
    extras.replaceChildren(card(doc, fieldRows(doc, jt, {
      who,
      label: chosen.label,
      due: chosen.due,
      onWho: picking('assignee', openWho, { members }),
      onLabel: picking('label', openLabel, { labels }),
      onDue: picking('due', openDay, {}),
    })));
  }

  let sheet = null;
  send.addEventListener('click', () => {
    if (!usable()) return;
    void once('save', async () => { if (await save(changes(), line)) sheet.close(); }, send);
  });
  for (const made of [name, text]) made.control.addEventListener('input', update);
  if (!before) drawExtras();
  update();
  sheet = openSheet(doc, host, { title, children: [pad(doc, [name.root, text.root]), extras, pad(doc, [line, send])] });
}

module.exports = {
  ticketWords, stateWord, dateText, dayText, readerReason, fieldRows, openState, openWho, openLabel, openDay, openTicketEditor,
};
