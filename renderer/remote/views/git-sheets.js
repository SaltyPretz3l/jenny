'use strict';

// The sheets of the Git page: branches, the commit text, where a send goes, and asking before a change is thrown away.
// `keep` is what one open Git screen remembers: the commit text and the step it is waiting for.
const {
  el, button, field, setText,
} = require('../remote-dom');
const { openSheet } = require('../remote-overlay');
const {
  card, cardRow, optionRow, statusLine, pad,
} = require('../remote-places');
const { confirmSheet } = require('./run-parts');
const { targetOf, baseName } = require('./files-parts');
const { gitProblem } = require('./git-words');

const MESSAGE_MAX = 10000;
const BRANCH_MAX = 250;

// One command. A refusal is said in the sheet's `line`, or at the top of the page, and answers null. `words` are the
// caller's own for a refusal, by its detail. `show` false leaves the page as it is.
async function gitSend(screen, operation, params, { line = null, show = true, words = {} } = {}) {
  const tell = (text) => { if (line) setText(line, text); else screen.say(text); };
  tell('');
  try {
    const answer = await screen.transport.command(operation, params);
    // Most changes are answered with the new state of the folder.
    if (show && 'available' in answer) screen.take(answer);
    else if (show) await screen.reload();
    return answer;
  } catch (error) {
    tell(Object.hasOwn(words, error?.detail) ? words[error.detail] : gitProblem(error, screen.jt));
    if (error?.reason === 'not_found') void screen.reload();
    return null;
  }
}

// Starts a commit, fetch, pull or push. The PC answers at once, so `done` closes the sheet before the page is read
// again; the page then follows the step and says how it ended.
async function startStep(screen, keep, operation, params, { line = null, done = () => {} } = {}) {
  if (!await gitSend(screen, operation, params, { line, show: false })) return;
  keep.awaited = { action: operation.slice('git.'.length), params };
  done();
  await screen.reload();
  // The same failure twice reads the same, and has to be noticed both times.
  screen.redraw();
}

function open(screen, title, children) {
  const host = screen.host();
  return openSheet(host.ownerDocument, host, { title, children });
}

const fileCountText = (jt, count) => (count === 1
  ? jt('remote.pwa.git.oneFileIn', '1 file goes in')
  : jt('remote.pwa.git.filesIn', '{count} files go in', { count }));

function commitSheet(screen, keep, count) {
  const { jt } = screen;
  const doc = screen.host().ownerDocument;
  const label = jt('remote.pwa.git.whatChanged', 'What did you change?');
  const input = field(doc, {
    id: 'commit-text', multiline: true, ariaLabel: label, placeholder: label, value: keep.message, maxLength: MESSAGE_MAX, dataset: { key: 'message' },
  });
  const line = statusLine(doc);
  const go = button(doc, {
    variant: 'primary', label: jt('remote.pwa.git.commit', 'Commit'), disabled: !keep.message.trim(), dataset: { key: 'do-commit' },
  });
  const sheet = open(screen, jt('remote.pwa.git.commit', 'Commit'), [
    pad(doc, [input.root, el(doc, 'p', { className: 'rp-note', text: fileCountText(jt, count) }), line, go]),
  ]);
  input.control.addEventListener('input', () => {
    keep.message = input.control.value;
    go.disabled = !keep.message.trim();
  });
  go.addEventListener('click', () => {
    void screen.once('git.commit', () => startStep(screen, keep, 'git.commit', { ...targetOf(screen.params()), message: keep.message.trim() }, { line, done: sheet.close }), go);
  });
}

async function branchSheet(screen) {
  const { jt } = screen;
  const doc = screen.host().ownerDocument;
  const target = targetOf(screen.params());
  const line = statusLine(doc);
  const list = el(doc, 'div');
  const sheet = open(screen, jt('remote.pwa.git.branches', 'Branches'), [pad(doc, [line]), list]);
  const words = {
    would_overwrite: jt('remote.pwa.git.replaces', 'You have changes that this branch would replace. Commit or discard them first.'),
    bad_params: jt('remote.pwa.git.badName', 'That name cannot be used.'),
  };
  const change = (params, control) => screen.once('git.switch', async () => {
    if (await gitSend(screen, 'git.switch', params, { line, words })) sheet.close();
  }, control);

  const answer = await gitSend(screen, 'git.branches', target, { line, show: false });
  if (!answer) return;
  const rows = answer.branches.map((name) => {
    const current = name === answer.current;
    const row = optionRow(doc, { label: name, pressed: current, data: { key: `branch:${name}` } });
    if (!current) row.addEventListener('click', () => { void change({ ...target, branch: name }, row); });
    return row;
  });
  const label = jt('remote.pwa.git.newBranch', 'New branch');
  const input = field(doc, {
    id: 'branch-name', ariaLabel: label, placeholder: label, maxLength: BRANCH_MAX, dataset: { key: 'branch-name' },
  });
  const create = button(doc, {
    variant: 'primary', label: jt('remote.pwa.git.createBranch', 'Create'), disabled: true, dataset: { key: 'create-branch' },
  });
  const form = pad(doc, [input.root, create]);
  form.hidden = true;
  const add = cardRow(doc, { iconName: 'plus', label, data: { key: 'new-branch' } });
  add.addEventListener('click', () => { form.hidden = false; input.control.focus(); });
  input.control.addEventListener('input', () => { create.disabled = !input.control.value.trim(); });
  create.addEventListener('click', () => { void change({ ...target, branch: input.control.value.trim(), create: true }, create); });
  list.append(...[
    card(doc, rows),
    answer.truncated ? el(doc, 'p', { className: 'rp-hint', text: jt('remote.pwa.files.first', 'Showing the first {count}.', { count: rows.length }) }) : null,
    card(doc, [add]),
    form,
  ].filter(Boolean));
}

// Says where the commits go before they leave the PC. A branch the server does not have yet needs a server picked.
function sendSheet(screen, keep, data) {
  const { jt } = screen;
  const doc = screen.host().ownerDocument;
  const { branch, upstream, remotes } = data;
  const first = upstream.state !== 'tracked';
  let remote = first && remotes.length > 1 ? null : (first ? remotes[0] : remotes.find((entry) => entry.name === upstream.remote));
  const where = el(doc, 'div');
  const showWhere = () => {
    where.replaceChildren(...(remote ? [
      el(doc, 'p', { className: 'rp-note', text: remote.name }),
      el(doc, 'p', { className: 'rp-path', text: remote.address }),
    ] : []));
  };
  const line = statusLine(doc);
  const go = button(doc, {
    variant: 'primary', label: jt('remote.pwa.git.send', 'Send'), disabled: first && !remote, dataset: { key: 'do-send' },
  });
  const picks = first && remotes.length > 1 ? remotes.map((entry) => optionRow(doc, {
    label: entry.name, note: entry.address, pressed: false, data: { key: `remote:${entry.name}` },
  })) : [];
  picks.forEach((row, index) => row.addEventListener('click', () => {
    remote = remotes[index];
    picks.forEach((other) => other.setAttribute('aria-pressed', String(other === row)));
    go.disabled = false;
  }));
  if (!picks.length) showWhere();
  let count = '';
  if (!first) count = data.ahead === 1 ? jt('remote.pwa.git.oneCommit', '1 commit') : jt('remote.pwa.git.commits', '{count} commits', { count: data.ahead });
  const sheet = open(screen, jt('remote.pwa.git.sendCommits', 'Send commits'), [
    pad(doc, [el(doc, 'p', { className: 'rp-note', text: branch })]),
    ...(picks.length ? [card(doc, picks)] : []),
    pad(doc, [where, count ? el(doc, 'p', { className: 'rp-note', text: count }) : null, line, go]),
  ]);
  go.addEventListener('click', () => {
    const params = { ...targetOf(screen.params()), branch, ...(first ? { remote: remote.name } : {}) };
    void screen.once('git.push', () => startStep(screen, keep, 'git.push', params, { line, done: sheet.close }), go);
  });
}

// The push address differs from the one commits come from. It goes there only after the owner has read it.
function otherAddressSheet(screen, keep, params, address) {
  const { jt } = screen;
  const doc = screen.host().ownerDocument;
  const line = statusLine(doc);
  const go = button(doc, { variant: 'primary', label: jt('remote.pwa.git.sendThere', 'Send there'), dataset: { key: 'send-there' } });
  const no = button(doc, { variant: 'ghost', label: jt('remote.pwa.git.doNotSend', 'Do not send'), dataset: { key: 'do-not-send' } });
  const sheet = open(screen, jt('remote.pwa.git.anotherTitle', 'Another address'), [pad(doc, [
    el(doc, 'p', { className: 'rp-note', text: jt('remote.pwa.git.otherAddress', 'This goes to another address than the one Jenny gets commits from.') }),
    el(doc, 'p', { className: 'rp-path', text: address }),
    line, go, no,
  ])]);
  no.addEventListener('click', sheet.close);
  go.addEventListener('click', () => {
    void screen.once('git.push', () => startStep(screen, keep, 'git.push', { ...params, confirmed_address: address }, { line, done: sheet.close }), go);
  });
}

// Asked once before a file goes back to what is in the commit under way, or in the last one. `file` is its row of the
// status. `done` runs after it did.
function discardSheet(screen, file, { done = () => {}, show = true } = {}) {
  const { jt } = screen;
  const { path } = file;
  const kept = file.staged
    ? jt('remote.pwa.git.discardUnstaged', 'What you changed after adding it to the commit is lost.')
    : jt('remote.pwa.git.discardNote', 'What changed in it since the last commit is lost.');
  confirmSheet(screen, {
    title: jt('remote.pwa.git.discardTitle', 'Discard changes to {name}?', { name: baseName(path) }),
    note: file.state === 'untracked' ? jt('remote.pwa.git.discardNew', 'It goes to the Recycle Bin on your PC.') : kept,
    off: file.unstaged ? '' : jt('remote.pwa.git.discardStaged', 'All of it is in the commit. Take it out of the commit first.'),
    yes: jt('remote.pwa.git.discard', 'Discard changes'),
    no: jt('remote.pwa.manage.keep', 'Keep it'),
    keys: ['confirm-discard', 'keep'],
    run: async (line) => {
      const answer = await gitSend(screen, 'git.discard', { ...targetOf(screen.params()), paths: [path] }, { line, show });
      if (!answer) return null;
      if (answer.failed?.length) {
        setText(line, jt('remote.pwa.git.couldNot', 'Git on your PC could not do that.'));
        return null;
      }
      return answer;
    },
    done,
  });
}

module.exports = {
  gitSend, startStep, commitSheet, branchSheet, sendSheet, otherAddressSheet, discardSheet,
};
