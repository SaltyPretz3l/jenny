'use strict';

// The history of a folder's branch, and one commit of it: its files, then one file's change.
const { el, button, rowButton } = require('../remote-dom');
const { createRunScreen } = require('./run-parts');
const {
  targetOf, baseName, folderOf, privateText,
} = require('./files-parts');
const { renderDiff } = require('./diff-view');
const { readWords, stateText, agoText } = require('./git-words');

const note = (doc, text) => el(doc, 'p', { className: 'rp-note rp-empty', text });

function logRows(doc, { commits }, screen) {
  const { jt, nav } = screen;
  if (!commits.length) return [note(doc, jt('remote.pwa.git.noCommits', 'No commits yet.'))];
  return commits.map((commit) => {
    const when = agoText(commit.at, jt);
    const row = rowButton(doc, {
      title: commit.subject,
      fact: when ? jt('remote.pwa.git.byWhen', '{author}, {when}', { author: commit.author, when }) : commit.author,
      data: { key: `commit:${commit.hash}` },
    });
    row.addEventListener('click', () => {
      const params = screen.params();
      nav.go('git-commit', {
        ...targetOf(params), hash: commit.hash, subject: commit.subject, name: params.name, backTo: { route: 'git-log', params },
      });
    });
    return row;
  });
}

function commitRows(doc, data, screen) {
  const { jt, nav } = screen;
  if (screen.params().path) {
    return [data.kind === 'other'
      ? note(doc, jt('remote.pwa.git.notText', 'This is not a text file.'))
      : el(doc, 'div', { className: 'rp-git-diff' }, [renderDiff(doc, data.diff, jt, { allowWrap: true })])];
  }
  const rows = data.files.map((file) => {
    const hidden = file.private === true;
    const row = button(doc, {
      plain: true,
      className: 'rp-row',
      disabled: hidden,
      dataset: { key: `file:${file.path}` },
      children: [
        el(doc, 'span', { className: 'rp-row__text' }, [
          el(doc, 'span', { className: 'rp-row__title', text: baseName(file.path) }),
          el(doc, 'span', { className: 'rp-row__fact', text: hidden ? privateText(jt) : folderOf(file.path) }),
        ]),
        el(doc, 'span', { className: 'rp-row__when', text: stateText(file.state, jt) }),
      ],
    });
    row.addEventListener('click', () => {
      const params = screen.params();
      nav.go('git-commit', { ...params, path: file.path, backTo: { route: 'git-commit', params } });
    });
    return el(doc, 'div', { className: 'rp-git-row' }, [row]);
  });
  return [
    ...rows,
    data.truncated ? el(doc, 'p', { className: 'rp-hint', text: jt('remote.pwa.files.first', 'Showing the first {count}.', { count: rows.length }) }) : null,
  ];
}

const createGitLogView = createRunScreen({
  operation: 'git.log',
  paramsOf: targetOf,
  draw: logRows,
  wordsOf: readWords,
  headerOf: (params, jt) => ({ title: jt('remote.pwa.git.history', 'History'), sub: params.name || '' }),
});

const createGitCommitView = createRunScreen({
  operation: 'git.commit_view',
  paramsOf: (params) => ({ ...targetOf(params), hash: params.hash, ...(params.path ? { path: params.path } : {}) }),
  draw: commitRows,
  wordsOf: readWords,
  headerOf: (params) => (params.path
    ? { title: baseName(params.path), sub: folderOf(params.path) || params.name || '' }
    : { title: params.subject || '', sub: params.name || '' }),
});

module.exports = { createGitLogView, createGitCommitView };
