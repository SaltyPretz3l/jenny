'use strict';

// Git from the phone (row 277): the status page of a chat's or a project's folder, and one file's change.
const { el, button } = require('../remote-dom');
const { icon } = require('../remote-icons');
const { card, cardRow } = require('../remote-places');
const { sprite } = require('../remote-sprite');
const { showToast } = require('../remote-toast');
const { watchHold } = require('../remote-hold');
const {
  createRunScreen, actionRow, addNote, grey,
} = require('./run-parts');
const {
  targetOf, baseName, folderOf, privateText,
} = require('./files-parts');
const { renderDiff } = require('./diff-view');
const { keptWhileSignedIn } = require('./chat-find-message');
const { readWords, reasonText, stateText, agoText } = require('./git-words');
const {
  gitSend, startStep, commitSheet, branchSheet, sendSheet, otherAddressSheet, discardSheet,
} = require('./git-sheets');

// What a folder's Git screen remembers while the phone is signed in, so looking at a change loses neither a half-written
// commit text nor how a step ended. The foot belongs to one drawing of the screen.
function keepOf(screen) {
  const folders = keptWhileSignedIn(screen.state, 'git', () => new Map());
  const key = JSON.stringify(targetOf(screen.params()));
  if (!folders.has(key)) folders.set(key, { message: '', awaited: null, foot: null });
  return folders.get(key);
}

const running = (data) => data.job?.state === 'running';

function doneText({ action, pulled }, jt) {
  if (action === 'commit') return jt('remote.pwa.git.committed', 'Committed.');
  if (action === 'push') return jt('remote.pwa.git.sent', 'Sent.');
  if (action === 'fetch') return jt('remote.pwa.git.checkedNow', 'Checked the server.');
  if (pulled === 1) return jt('remote.pwa.git.gotOne', 'Got 1 commit.');
  return pulled ? jt('remote.pwa.git.got', 'Got {count} commits.', { count: pulled }) : jt('remote.pwa.git.gotNone', 'Nothing new to get.');
}

// Says how a step this screen saw running has ended, once.
function follow(screen, keep, data) {
  const { job } = data;
  if (job?.state === 'running') {
    keep.awaited ??= { action: job.action, params: null };
    return;
  }
  const { awaited } = keep;
  if (!job || !awaited || job.action !== awaited.action) return;
  keep.awaited = null;
  if (job.state === 'done') {
    if (job.action === 'commit') keep.message = '';
    showToast(screen.host().ownerDocument, doneText(job, screen.jt));
  } else if (job.reason === 'other_address' && awaited.params && job.address) {
    // After the page is drawn, which would otherwise take the focus back from the sheet.
    queueMicrotask(() => { if (screen.host()) otherAddressSheet(screen, keep, awaited.params, job.address); });
  }
}

// Why commit, switch, get and send wait, or ''.
function operationText({ operation }, jt) {
  if (!operation) return '';
  return ['merge', 'rebase'].includes(operation)
    ? jt('remote.pwa.git.merging', 'A merge is not finished. Finish it on your PC.')
    : jt('remote.pwa.git.halfDone', 'A step is not finished. Finish it on your PC.');
}

function serverCard(doc, data, screen) {
  const { jt } = screen;
  const keep = keepOf(screen);
  const held = Boolean(data.operation) || running(data);
  const branchRow = cardRow(doc, {
    iconName: 'branch',
    label: data.detached ? jt('remote.pwa.git.noBranchNow', 'Not on a branch') : data.branch,
    data: { key: 'branch' },
  });
  grey(branchRow, held || data.detached);
  branchRow.addEventListener('click', () => { void branchSheet(screen); });
  const rows = [branchRow];
  const run = (key, work) => () => { void screen.once(key, work); };

  if (data.remotes.length) {
    const tracked = data.upstream.state === 'tracked';
    const row = (key, iconName, label, value, off, reason, onTap) => {
      const node = actionRow(doc, { iconName, label, key, onTap });
      if (value) node.append(el(doc, 'span', { className: 'rp-set__v', text: value }));
      if (reason) addNote(doc, node, reason);
      grey(node, held || off);
      return node;
    };
    const detached = data.detached ? jt('remote.pwa.git.noBranchNow', 'Not on a branch') : '';
    rows.push(row(
      'get',
      'download',
      jt('remote.pwa.git.get', 'Get new commits'),
      data.behind ? jt('remote.pwa.git.newCount', '{count} new', { count: data.behind }) : '',
      data.detached || !tracked,
      detached || (tracked ? '' : jt('remote.pwa.git.sendFirst', 'Send this branch first.')),
      run('git.pull', () => startStep(screen, keep, 'git.pull', { ...targetOf(screen.params()), branch: data.branch })),
    ));
    const nothing = tracked && !data.ahead;
    rows.push(row(
      'send',
      'upload',
      tracked ? jt('remote.pwa.git.sendCommits', 'Send commits') : jt('remote.pwa.git.sendNew', 'Send this branch for the first time'),
      data.ahead && tracked ? jt('remote.pwa.git.toSend', '{count} to send', { count: data.ahead }) : '',
      data.detached || nothing,
      detached || (nothing ? jt('remote.pwa.git.nothingToSend', 'Nothing to send.') : ''),
      () => sendSheet(screen, keep, data),
    ));
    const ago = data.checked_at === null ? '' : agoText(data.checked_at, jt);
    rows.push(row(
      'check',
      'redo',
      jt('remote.pwa.git.check', 'Check the server'),
      '',
      false,
      ago ? jt('remote.pwa.git.checkedAgo', 'Checked {when}', { when: ago }) : '',
      run('git.fetch', () => startStep(screen, keep, 'git.fetch', targetOf(screen.params()))),
    ));
  }
  const history = cardRow(doc, { iconName: 'clock', label: jt('remote.pwa.git.history', 'History'), data: { key: 'history' } });
  history.addEventListener('click', () => {
    const params = screen.params();
    screen.nav.go('git-log', { ...targetOf(params), name: params.name, backTo: { route: 'git', params } });
  });
  rows.push(history);
  return [
    card(doc, rows),
    data.remotes.length ? null : el(doc, 'p', { className: 'rp-hint', text: jt('remote.pwa.git.noRemote', 'This project has no server to send to.') }),
  ];
}

function jobLine(doc, data, screen) {
  const { jt } = screen;
  const { job } = data;
  if (job?.state === 'failed') {
    const files = job.files?.length ? ` ${job.files.join(', ')}` : '';
    return el(doc, 'p', { className: 'rp-note rp-notice rp-git-files', text: `${reasonText(job.reason, jt)}${files}`, data: { role: 'git-failed' } });
  }
  if (!running(data)) return null;
  const words = {
    commit: jt('remote.pwa.git.committing', 'Committing…'),
    fetch: jt('remote.pwa.git.checking', 'Checking the server…'),
    pull: jt('remote.pwa.git.getting', 'Getting commits…'),
    push: jt('remote.pwa.git.sending', 'Sending…'),
  };
  const stop = button(doc, { variant: 'ghost', size: 'sm', label: jt('remote.pwa.git.stop', 'Stop'), dataset: { key: 'stop' } });
  stop.addEventListener('click', () => { void screen.once('git.stop', () => gitSend(screen, 'git.stop', targetOf(screen.params())), stop); });
  return el(doc, 'div', { className: 'rp-git-job', attrs: { role: 'status' } }, [
    sprite(doc, 'run'), el(doc, 'span', { className: 'rp-note', text: words[job.action] || '' }), stop,
  ]);
}

// One file of a group: a row that opens its change, and the button that moves it to the other group.
function fileLine(doc, data, screen, file, group) {
  const { jt } = screen;
  const name = baseName(file.path);
  const staged = group === 'staged';
  const hidden = file.private === true;
  const row = button(doc, {
    plain: true,
    className: 'rp-row',
    disabled: hidden,
    dataset: { key: `change:${group}:${file.path}` },
    children: [
      el(doc, 'span', { className: 'rp-row__text' }, [
        el(doc, 'span', { className: 'rp-row__title', text: name }),
        el(doc, 'span', { className: 'rp-row__fact', text: hidden ? privateText(jt) : folderOf(file.path) }),
      ]),
      el(doc, 'span', { className: 'rp-row__when', text: stateText(file.state, jt) }),
    ],
  });
  if (hidden) return el(doc, 'div', { className: 'rp-git-row' }, [row]);
  const held = watchHold(row, { onHold: () => discardSheet(screen, file) });
  row.addEventListener('click', () => {
    if (held()) return;
    const params = screen.params();
    screen.nav.go('git-change', { ...targetOf(params), path: file.path, name: params.name, backTo: { route: 'git', params } });
  });
  const operation = staged ? 'git.unstage' : 'git.stage';
  const move = button(doc, {
    plain: true,
    className: 'rp-roundbtn',
    disabled: running(data),
    ariaLabel: staged
      ? jt('remote.pwa.git.unstageFile', 'Take {name} out of the commit', { name })
      : jt('remote.pwa.git.stageFile', 'Add {name} to the commit', { name }),
    dataset: { key: `${staged ? 'unstage' : 'stage'}:${file.path}` },
    children: [icon(doc, staged ? 'x' : 'plus')],
  });
  move.addEventListener('click', () => {
    void screen.once(`${operation}:${file.path}`, () => gitSend(screen, operation, { ...targetOf(screen.params()), paths: [file.path] }), move);
  });
  return el(doc, 'div', { className: 'rp-git-row' }, [row, move]);
}

function group(doc, data, screen, name) {
  const { jt } = screen;
  const staged = name === 'staged';
  const files = data.files.filter((file) => file[name]);
  if (!files.length) return [];
  const paths = files.filter((file) => file.private !== true).map((file) => file.path);
  const operation = staged ? 'git.unstage' : 'git.stage';
  const all = button(doc, {
    variant: 'ghost',
    size: 'sm',
    label: jt('remote.pwa.git.all', 'All'),
    disabled: running(data) || !paths.length,
    ariaLabel: staged
      ? jt('remote.pwa.git.unstageAll', 'Take all out of the commit')
      : jt('remote.pwa.git.stageAll', 'Add all changes to the commit'),
    dataset: { key: `all:${name}` },
  });
  all.addEventListener('click', () => {
    void screen.once(operation, () => gitSend(screen, operation, { ...targetOf(screen.params()), paths }), all);
  });
  const title = staged ? jt('remote.pwa.git.ready', 'Ready to commit') : jt('remote.pwa.git.changes', 'Changes');
  return [
    el(doc, 'div', { className: 'rp-git-head' }, [el(doc, 'h3', { className: 'rp-subhead', text: title }), all]),
    ...files.map((file) => fileLine(doc, data, screen, file, name)),
  ];
}

// The foot stays outside the scrolling page, and only its words and state change.
function drawFoot(doc, data, screen) {
  const { jt } = screen;
  const keep = keepOf(screen);
  if (!data.available) {
    keep.foot?.node.remove();
    keep.foot = null;
    return;
  }
  if (keep.foot?.node.parentNode !== screen.host()) {
    const why = el(doc, 'p', { className: 'rp-note', data: { role: 'foot-reason' } });
    const go = button(doc, { variant: 'primary', label: jt('remote.pwa.git.commit', 'Commit'), dataset: { key: 'commit' } });
    go.addEventListener('click', () => commitSheet(screen, keep, screen.data().files.filter((file) => file.staged).length));
    keep.foot = { node: el(doc, 'div', { className: 'rp-foot rp-foot--stack' }, [why, go]), why, go };
    screen.host().append(keep.foot.node);
  }
  let reason = operationText(data, jt);
  if (!reason && running(data)) reason = jt('remote.pwa.git.wait', 'Wait for this step to finish.');
  if (!reason && !data.files.some((file) => file.staged)) reason = jt('remote.pwa.git.nothingReady', 'Nothing is ready to commit.');
  keep.foot.why.textContent = reason;
  keep.foot.go.disabled = Boolean(reason);
}

function draw(doc, data, screen) {
  const { jt } = screen;
  drawFoot(doc, data, screen);
  if (!data.available) return [el(doc, 'p', { className: 'rp-note rp-empty', text: reasonText(data.reason, jt) })];
  follow(screen, keepOf(screen), data);
  const operation = operationText(data, jt);
  return [
    ...serverCard(doc, data, screen),
    operation ? el(doc, 'p', { className: 'rp-note rp-notice', text: operation }) : null,
    jobLine(doc, data, screen),
    ...group(doc, data, screen, 'staged'),
    ...group(doc, data, screen, 'unstaged'),
    data.files.length ? null : el(doc, 'p', { className: 'rp-note rp-empty', text: jt('remote.pwa.git.clean', 'Nothing has changed.') }),
    data.truncated ? el(doc, 'p', { className: 'rp-hint', text: jt('remote.pwa.files.first', 'Showing the first {count}.', { count: data.files.length }) }) : null,
  ];
}

const createGitView = createRunScreen({
  operation: 'git.status',
  paramsOf: targetOf,
  draw,
  busy: running,
  wordsOf: readWords,
  headerOf: (params, jt) => ({ title: jt('remote.pwa.git.title', 'Git'), sub: params.name || '' }),
});

// One change.
function createGitChangeView(deps) {
  const { nav, jt } = deps;
  let more = null;
  let shown = null;

  const view = createRunScreen({
    operation: 'git.diff',
    paramsOf: (params) => ({ ...targetOf(params), path: params.path }),
    wordsOf: readWords,
    draw(doc, data, screen) {
      shown = screen;
      const closed = data.diff?.sensitive === true;
      more.disabled = closed;
      screen.host().querySelector(':scope > .rp-foot')?.remove();
      if (!closed && data.state !== 'deleted') {
        const openFile = button(doc, { label: jt('remote.pwa.files.openWhole', 'Open the whole file'), dataset: { key: 'open-file' } });
        openFile.addEventListener('click', () => {
          const params = screen.params();
          nav.go('file', { ...targetOf(params), path: params.path, name: params.name, backTo: { route: 'git-change', params } });
        });
        screen.host().append(el(doc, 'div', { className: 'rp-foot' }, [openFile]));
      }
      return [data.kind === 'other'
        ? el(doc, 'p', { className: 'rp-note rp-empty', text: jt('remote.pwa.git.notText', 'This is not a text file.') })
        : el(doc, 'div', { className: 'rp-git-diff' }, [renderDiff(doc, data.diff, jt, { allowWrap: true })])];
    },
  })(deps);

  return Object.freeze({
    ...view,
    mount(host, params = {}) {
      more = button(host.ownerDocument, {
        plain: true,
        className: 'rp-roundbtn',
        disabled: true,
        ariaLabel: jt('remote.pwa.git.more', 'More'),
        children: [icon(host.ownerDocument, 'more')],
      });
      more.addEventListener('click', () => discardSheet(shown, shown.data(), {
        show: false,
        // The person may have gone on before the PC answered.
        done: () => { if (shown.host()) nav.back(); },
      }));
      nav.setHeader({ title: baseName(params.path), sub: folderOf(params.path) || params.name || '', trailing: more });
      view.mount(host, params);
    },
  });
}

module.exports = { createGitView, createGitChangeView };
