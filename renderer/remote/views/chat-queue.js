'use strict';

// The messages that wait for the running reply to end (row 277, Wave 2): one quiet line over the message box, and the
// sheet that lists them. The list is the PC's, from the chat's snapshot; nothing is kept here.
const { el, button, field } = require('../remote-dom');
const { icon } = require('../remote-icons');
const { openSheet } = require('../remote-overlay');
const { reconcileList } = require('../remote-list');

function createQueue(doc, {
  jt, transport, sessionId, host, wanted, reread, onProblem, problemText,
}) {
  const count = el(doc, 'span', { className: 'rp-queueline__count' });
  const first = el(doc, 'span', { className: 'rp-queueline__first' });
  const line = button(doc, {
    id: 'queue-open',
    plain: true,
    className: 'rp-queueline',
    ariaHaspopup: 'dialog',
    dataset: { role: 'queue-line' },
    children: [icon(doc, 'chat'), count, first],
  });
  line.hidden = true;
  let items = [];
  let connected = true;
  let sheet = null;
  let list = null;
  let note = null;

  function say(text) {
    if (sheet) note.textContent = text;
    else if (text) onProblem(text);
  }

  // Buttons stay off while one is on its way, so a second tap cannot send it twice.
  async function act(node, operation, params) {
    const controls = [...node.querySelectorAll('button')];
    for (const control of controls) control.disabled = true;
    say('');
    try {
      await transport.command(operation, { session_id: sessionId, ...params });
    } catch (error) {
      if (!wanted() || error?.reason === 'check_needed') return;
      const started = error?.reason === 'stale_approval' || error?.detail === 'not_waiting';
      say(started ? jt('remote.pwa.queue.started', 'She has started on that one.') : problemText(error));
    } finally {
      if (wanted()) {
        for (const control of controls) control.disabled = !connected;
        void reread();
      }
    }
  }

  // A picture or a recording may wait without words.
  const textOf = (item) => item.text || (item.files ? jt('remote.pwa.chat.attached', 'Attached: {names}', { names: item.files.join(', ') }) : '');

  function row(item) {
    const ids = { work_id: item.work_id, expected_revision: item.revision };
    const words = el(doc, 'p', { className: 'rp-queued__t', text: textOf(item) });
    const acts = el(doc, 'div', { className: 'rp-queued__acts' });
    const node = el(doc, 'div', { className: 'rp-queued', data: { 'work-id': item.work_id } }, [
      words,
      item.state === 'paused'
        ? el(doc, 'p', { className: 'rp-note', text: jt('remote.pwa.queue.paused', 'Waiting since Jenny was restarted') }) : null,
      acts,
    ]);
    const action = (id, label, onClick) => {
      const control = button(doc, { id, plain: true, className: 'rp-quietbtn', label });
      control.addEventListener('click', onClick);
      acts.appendChild(control);
      return control;
    };
    if (item.state === 'paused') {
      action('queue-resume', jt('remote.pwa.queue.sendNow', 'Send now'), () => { void act(node, 'chat.resume', ids); });
    }
    if (item.can_edit) {
      let form = null;
      action('queue-edit', jt('remote.pwa.queue.edit', 'Edit'), () => {
        if (form) return;
        const input = field(doc, { id: 'rp-queued', ariaLabel: jt('remote.pwa.chat.message', 'Message'), multiline: true, rows: 3 });
        input.control.value = item.text;
        const save = button(doc, { id: 'queue-save', variant: 'primary', size: 'sm', label: jt('remote.pwa.queue.save', 'Save') });
        save.addEventListener('click', () => {
          const text = input.control.value.trim();
          if (text) void act(node, 'chat.queue_edit', { ...ids, text });
        });
        form = el(doc, 'div', { className: 'rp-queued__form' }, [el(doc, 'div', { className: 'rp-field' }, [input.root]), save]);
        words.hidden = true;
        acts.before(form);
        input.control.focus();
      });
    }
    action('queue-remove', jt('remote.pwa.queue.takeBack', 'Take back'), () => { void act(node, 'chat.queue_remove', ids); });
    for (const control of node.querySelectorAll('button')) control.disabled = !connected;
    return node;
  }

  function draw() {
    reconcileList(list, items, {
      key: (item) => item.work_id,
      signature: (item) => JSON.stringify([item.revision, item.state, item.text, item.can_edit]),
      build: row,
    });
  }

  function open() {
    list = el(doc, 'div', { className: 'rp-card' });
    note = el(doc, 'p', { className: 'rp-note rp-notice rp-queued__note', attrs: { role: 'status' } });
    const mine = openSheet(doc, host, {
      title: jt('remote.pwa.queue.title', 'Waiting messages'),
      children: [
        el(doc, 'p', { className: 'rp-note rp-queued__note', text: jt('remote.pwa.queue.how', 'They are sent one by one, also after you press Stop.') }),
        list,
        note,
      ],
      onClose: () => { if (sheet === mine) sheet = null; },
    });
    sheet = mine;
    draw();
  }
  line.addEventListener('click', open);

  function close() {
    if (sheet) sheet.close();
    sheet = null;
  }

  function sync(next, online) {
    items = next;
    // Turned off and on in place: a row drawn again would lose what is being typed in it.
    if (sheet && online !== connected) for (const control of list.querySelectorAll('button')) control.disabled = !online;
    connected = online;
    line.hidden = !items.length;
    if (!items.length) {
      // What the sheet was about to say still needs saying once it is gone.
      const left = sheet ? note.textContent : '';
      close();
      if (left) onProblem(left);
      return;
    }
    count.textContent = items.length === 1
      ? jt('remote.pwa.queue.one', '1 message waiting')
      : jt('remote.pwa.queue.many', '{count} messages waiting', { count: items.length });
    first.textContent = textOf(items[0]);
    if (sheet) draw();
  }

  return Object.freeze({ node: line, sync, close });
}

module.exports = { createQueue };
