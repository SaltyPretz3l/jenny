'use strict';

// The sheets of the phone's Connections screen (row 277, G16): one connection, the command it would run, and adding
// one. The PC keeps its order: test, look at the tools, approve, then turn on. A key is never typed here.
const {
  el, clear, button, field, setText,
} = require('../remote-dom');
const { openSheet } = require('../remote-overlay');
const {
  card, optionRow, switchRow, statusLine, pad,
} = require('../remote-places');
const toggleSwitch = require('../../inventory/toggle-switch');
const {
  runProblem, confirmSheet, actionRow, grey,
} = require('./run-parts');

const readOnlyText = (jt) => jt('remote.pwa.connections.readOnly', 'Connections can only be changed on your PC right now.');
const nextStartText = (jt) => jt('remote.pwa.connections.nextStart', 'Saved. It takes effect when Jenny restarts.');
const onProgram = (jt) => jt('remote.pwa.connections.program', 'A program on your PC');

function connectionWords(jt) {
  return {
    duplicate_server_identity: () => jt('remote.pwa.connections.nameTaken', 'There is already one with that name.'),
    plaintext_secret: () => jt('remote.pwa.connections.looksLikeKey', 'That looks like a key. Add keys on your PC.'),
    key_on_pc: () => jt('remote.pwa.connections.keyOnPc', 'Add keys on your PC.'),
    trust_review_required: () => jt('remote.pwa.connections.approveFirst', 'Test and approve it first.'),
    inspection_required: () => jt('remote.pwa.connections.testAgain', 'Test it again first.'),
    command_too_long: () => jt('remote.pwa.connections.tooLong', 'The command is too long to show here. Set it up on your PC.'),
    sidecar_unavailable: () => jt('remote.pwa.connections.engineDown', "Jenny's engine is not running."),
    inspect_unavailable: () => jt('remote.pwa.connections.testFailed', 'The test did not work. Your PC may know more.'),
    stdio_not_confirmed: () => jt('remote.pwa.connections.changed', 'The command changed. Test it again.'),
  };
}


// The whole command, as the PC would run it: never cut, and nothing but text.
function askRun(doc, screen, name, asked) {
  const { jt } = screen;
  const line = statusLine(doc);
  const run = button(doc, { variant: 'primary', label: jt('remote.pwa.connections.run', 'Run it'), dataset: { key: 'run-command' } });
  const cancel = button(doc, { variant: 'ghost', label: jt('remote.pwa.approval.cancel', 'Cancel'), dataset: { key: 'run-cancel' } });
  const sheet = openSheet(doc, screen.host(), {
    title: jt('remote.pwa.connections.runAsk', 'Run this on your PC?'),
    children: [pad(doc, [
      el(doc, 'div', { className: 'rp-code', data: { wrap: 'true' } }, asked.command.map((text) => el(doc, 'span', { className: 'rp-line', text }))),
      asked.variables.length ? el(doc, 'p', {
        className: 'rp-run-wrap', text: jt('remote.pwa.connections.uses', 'Uses {names}', { names: asked.variables.join(', ') }),
      }) : null,
      el(doc, 'p', { text: jt('remote.pwa.connections.permissions', 'It runs with your permissions on your PC.') }),
      run, cancel, line,
    ])],
  });
  cancel.addEventListener('click', sheet.close);
  run.addEventListener('click', () => {
    void screen.once('run', async () => {
      const answer = await screen.send('connections.test', { name, digest: asked.digest }, { line });
      if (!answer) return;
      sheet.close();
      // It changed between the two taps: the new command is shown before anything runs.
      if (answer.state === 'confirm' && screen.host()) askRun(doc, screen, name, answer);
    });
  });
}

// One connection. `page.follow` hands it each new read, and it changes only what differs.
function openConnection(doc, screen, page, name, firstLine = '') {
  const { jt } = screen;
  let sheet = null;
  let seen = false;
  let drawnTest = '';
  const what = el(doc, 'p', { className: 'rp-note rp-note--block rp-run-wrap' });
  const keyLine = el(doc, 'p', { className: 'rp-note rp-notice' });
  const line = statusLine(doc);
  setText(line, firstLine);
  const use = switchRow(doc, {
    id: 'rp-conn-on', iconName: 'check', label: jt('remote.pwa.connections.use', 'Let Jenny use it'), description: ' ', onTap: (next) => { void turn(next); },
  });
  use.track.setAttribute('data-key', 'conn-on');
  // Until its row is read there is nothing to switch.
  toggleSwitch.setDisabled(use.track, true);
  const testWords = () => jt('remote.pwa.connections.test', 'Test it');
  const testRow = actionRow(doc, {
    iconName: 'play', label: testWords(), key: 'conn-test', onTap: () => { void screen.once('test', test); },
  });
  const result = el(doc, 'div');
  const removeRow = actionRow(doc, {
    iconName: 'trash', label: jt('remote.pwa.connections.remove', 'Remove'), key: 'conn-remove', onTap: removeAsked,
  });

  // Sends a change and says so when the running engine has not taken it yet.
  async function change(operation, params, where = line) {
    const answer = await screen.send(operation, params, { line: where });
    if (answer?.applied === false) setText(line, nextStartText(jt));
    return answer;
  }

  const turn = (next) => screen.once('on', () => change('connections.set_enabled', { name, on: next }), use.track);

  async function test() {
    const answer = await screen.send('connections.test', { name }, { line });
    if (answer?.state === 'confirm' && screen.host()) askRun(doc, screen, name, answer);
  }

  function removeAsked() {
    confirmSheet(screen, {
      title: jt('remote.pwa.connections.removeAsk', 'Remove {name}?', { name }),
      yes: jt('remote.pwa.connections.remove', 'Remove'),
      no: jt('remote.pwa.manage.keep', 'Keep it'),
      keys: ['remove-go', 'remove-keep'],
      run: async (where) => {
        const answer = await screen.send('connections.remove', { name }, { line: where });
        if (!answer) return null;
        sheet.close();
        if (answer.applied === false) screen.say(nextStartText(jt));
        return answer;
      },
    });
  }

  function drawResult(test, readOnly) {
    clear(result);
    if (test?.state === 'failed') {
      const why = Object.hasOwn(screen.words, test.reason) ? screen.words[test.reason] : screen.words.inspect_unavailable;
      result.append(el(doc, 'p', { className: 'rp-note rp-notice', text: why() }));
    }
    if (test?.state !== 'done') return;
    const count = test.tools.length;
    const approve = button(doc, {
      variant: 'primary',
      label: count === 1 ? jt('remote.pwa.connections.approveOne', 'Approve this tool')
        : jt('remote.pwa.connections.approve', 'Approve these {count} tools', { count }),
      disabled: readOnly,
      dataset: { key: 'conn-approve' },
    });
    approve.addEventListener('click', () => {
      void screen.once('approve', () => change('connections.approve', { name, tools_digest: test.tools_digest }));
    });
    result.append(
      el(doc, 'h3', { className: 'rp-subhead', text: jt('remote.pwa.how.tools', 'Tools') }),
      el(doc, 'ul', { className: 'rp-run-tools' }, test.tools.map((tool) => el(doc, 'li', { text: tool }))),
      pad(doc, [approve]),
    );
  }

  function update(data) {
    const row = data.connections.find((entry) => entry.name === name);
    // One just added may not be in this read yet; one that was here and is gone was removed.
    if (!row) { if (seen) sheet.close(); return; }
    seen = true;
    setText(what, row.transport === 'sse'
      ? jt('remote.pwa.connections.connectsTo', 'Connects to {target}', { target: row.target })
      : jt('remote.pwa.connections.runsProgram', 'Runs a program on your PC'));
    const needsKey = row.needs_key && !row.has_key;
    setText(keyLine, needsKey ? jt('remote.pwa.connections.needsKey', 'It needs a key. Finish on your PC, under Settings, Connections.') : '');
    toggleSwitch.setChecked(use.track, row.on);
    toggleSwitch.setDisabled(use.track, data.read_only || !row.approved);
    let why = row.approved ? '' : screen.words.trust_review_required();
    if (data.read_only) why = readOnlyText(jt);
    setText(use.why, why);
    use.why.hidden = !why;
    const testing = row.test?.state === 'running';
    grey(testRow, needsKey || testing);
    if (testing) testRow.setAttribute('aria-busy', 'true'); else testRow.removeAttribute('aria-busy');
    setText(testRow.querySelector('.rp-set__t'), testing ? jt('remote.pwa.connections.testing', 'Testing…') : testWords());
    grey(removeRow, data.read_only);
    const next = JSON.stringify([row.test, data.read_only]);
    if (next !== drawnTest) {
      drawnTest = next;
      drawResult(row.test, data.read_only);
    }
  }

  sheet = openSheet(doc, screen.host(), {
    title: name,
    children: [what, keyLine, card(doc, [use.root, testRow]), result, line, card(doc, [removeRow])],
    onClose: () => { page.follow = null; },
  });
  sheet.panel.classList.add('rp-sheet--tall');
  page.follow = update;
  update(screen.data());
}

function openAddConnection(doc, screen, page) {
  const { jt } = screen;
  let transport = 'sse';
  let needsKey = false;
  const entry = (options) => {
    const made = field(doc, { spellcheck: false, ...options });
    made.control.setAttribute('autocapitalize', 'off');
    made.control.addEventListener('input', paint);
    return made;
  };
  const name = entry({ id: 'rp-conn-name', label: jt('remote.pwa.manage.name', 'Name'), maxLength: 64 });
  const url = entry({ id: 'rp-conn-url', label: jt('remote.pwa.connections.address', 'Address'), maxLength: 2048 });
  const command = entry({ id: 'rp-conn-command', label: jt('remote.pwa.connections.programName', 'Program'), maxLength: 1024 });
  const args = entry({ id: 'rp-conn-args', label: jt('remote.pwa.connections.arguments', 'Arguments, one on each line'), multiline: true });
  const kind = (value, label, key) => optionRow(doc, {
    label, pressed: false, data: { key }, onPick: () => { transport = value; paint(); },
  });
  const web = kind('sse', jt('remote.pwa.connections.web', 'A web address'), 'add-web');
  const program = kind('stdio', onProgram(jt), 'add-program');
  const key = switchRow(doc, {
    id: 'rp-conn-key',
    iconName: 'lock',
    label: jt('remote.pwa.connections.wantsKey', 'It needs a key'),
    // Nothing is sent by this one: it is part of what is being typed.
    onTap: (next) => { needsKey = next; toggleSwitch.setChecked(key.track, next); },
  });
  key.track.setAttribute('data-key', 'add-needs-key');
  const webPart = el(doc, 'div', {}, [pad(doc, [url.root]), card(doc, [key.root])]);
  const programPart = pad(doc, [command.root, args.root]);
  const save = button(doc, { variant: 'primary', label: jt('remote.pwa.manage.save', 'Save'), dataset: { key: 'add-save' } });
  const line = statusLine(doc);
  let sheet = null;

  const address = () => (transport === 'sse' ? url : command).control.value.trim();

  function paint() {
    web.setAttribute('aria-pressed', String(transport === 'sse'));
    program.setAttribute('aria-pressed', String(transport === 'stdio'));
    webPart.hidden = transport !== 'sse';
    programPart.hidden = transport !== 'stdio';
    save.disabled = !name.control.value.trim() || !address();
  }

  async function add() {
    const made = name.control.value.trim();
    const params = transport === 'sse'
      ? { name: made, transport, url: address(), ...(needsKey ? { needs_key: true } : {}) }
      : { name: made, transport, command: address(), args: args.control.value.split('\n').map((part) => part.trim()).filter(Boolean) };
    setText(line, '');
    let answer;
    try {
      answer = await screen.transport.command('connections.add', params);
    } catch (error) {
      // A refusal without words of its own is about what was typed.
      const typed = error?.reason === 'invalid_request' && !Object.hasOwn(screen.words, error.detail);
      setText(line, typed ? jt('remote.pwa.connections.notAccepted', 'Your PC did not accept that. Check what you typed.')
        : runProblem(error, jt, screen.words));
      return;
    }
    await screen.reload();
    sheet.close();
    if (screen.host()) openConnection(doc, screen, page, made, answer.applied === false ? nextStartText(jt) : '');
  }

  save.addEventListener('click', () => { void screen.once('add', add); });
  paint();
  sheet = openSheet(doc, screen.host(), {
    title: jt('remote.pwa.connections.add', 'Add a connection'),
    children: [
      pad(doc, [name.root]),
      card(doc, [web, program]),
      webPart,
      programPart,
      el(doc, 'p', { className: 'rp-note rp-note--block', text: jt('remote.pwa.connections.noKeys', 'Never type a key here. Keys are added on your PC.') }),
      pad(doc, [save, line]),
    ],
  });
}

module.exports = {
  openConnection, openAddConnection, connectionWords, readOnlyText,
};
