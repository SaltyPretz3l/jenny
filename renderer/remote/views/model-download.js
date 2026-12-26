'use strict';

// Downloads on the phone's Models screen (row 277, G15): what is coming down to the PC, and the sheet that gets a model
// from Ollama or from Hugging Face.
const {
  el, clear, button, field, setText,
} = require('../remote-dom');
const { openSheet } = require('../remote-overlay');
const {
  card, cardRow, optionRow, statusLine, glyph, pad,
} = require('../remote-places');
const { reconcileList } = require('../remote-list');
const { runProblem } = require('./run-parts');

// Any other word is a download still on its way.
const ENDED = new Set(['completed', 'done', 'failed', 'cancelled']);

function downloadsOf(data) {
  const hf = data.hf_download;
  return [
    ...(hf ? [{ ...hf, key: 'hf', name: hf.repo }] : []),
    ...data.pulls.map((pull) => ({ ...pull, key: `pull:${pull.model}`, name: pull.model })),
  ];
}

const downloading = (data) => downloadsOf(data).some((item) => !ENDED.has(item.state));

const gigabytes = (bytes) => (bytes / 1024 ** 3).toFixed(1);

function progressText(item, { jt, words }) {
  if (item.state === 'completed' || item.state === 'done') return jt('remote.pwa.full.done', 'Done');
  if (item.state === 'cancelled') return jt('remote.pwa.models.cancelled', 'Cancelled');
  if (item.state === 'cancelling') return jt('remote.pwa.work.stopping', 'Stopping');
  if (item.state === 'failed') {
    // A Hugging Face reason has its words under the name its refusal has.
    const why = words[`hf_${item.reason}`] || words[item.reason];
    return why ? why() : jt('remote.pwa.models.downloadFailed', 'It did not finish.');
  }
  const parts = [`${item.percent}%`];
  if (item.total_bytes > 0) {
    parts.push(jt('remote.pwa.models.ofGigabytes', '{done} of {total} GB', { done: gigabytes(item.received_bytes), total: gigabytes(item.total_bytes) }));
  }
  return parts.join(' · ');
}

function openGetModel(doc, screen) {
  const { jt } = screen;
  const canHf = screen.data().can_download_hf === true;
  let looking = false;

  const name = field(doc, {
    id: 'rp-ollama-name', label: jt('remote.pwa.models.ollamaName', 'Model name, such as qwen3:8b'), maxLength: 512, spellcheck: false,
  });
  const download = button(doc, {
    variant: 'primary', label: jt('remote.pwa.models.download', 'Download'), disabled: true, dataset: { key: 'ollama-download' },
  });
  const ollamaLine = statusLine(doc);
  const repo = field(doc, {
    id: 'rp-hf-repo', label: jt('remote.pwa.models.hfAddress', 'owner/name or its address'), maxLength: 300, spellcheck: false, disabled: !canHf,
  });
  const find = button(doc, { label: jt('remote.pwa.models.find', 'Find'), disabled: true, dataset: { key: 'hf-find' } });
  const hfLine = statusLine(doc);
  if (!canHf) setText(hfLine, jt('remote.pwa.models.noHf', 'Your PC cannot download from Hugging Face right now.'));
  const versions = card(doc, []);
  versions.hidden = true;
  for (const { control } of [name, repo]) control.setAttribute('autocapitalize', 'off');

  const sheet = openSheet(doc, screen.host(), {
    title: jt('remote.pwa.models.get', 'Get a model'),
    children: [
      el(doc, 'h3', { className: 'rp-subhead', text: jt('remote.pwa.models.fromOllama', 'From Ollama') }),
      pad(doc, [name.root, download, ollamaLine]),
      el(doc, 'h3', { className: 'rp-subhead', text: jt('remote.pwa.models.fromHf', 'From Hugging Face') }),
      pad(doc, [repo.root, find, hfLine]),
      versions,
    ],
  });

  // Starts a download and closes the sheet, or says why not beside what asked.
  const start = (operation, params, line) => screen.once('start', async () => {
    if (await screen.send(operation, params, { line })) sheet.close();
  });

  const size = () => {
    download.disabled = !name.control.value.trim();
    find.disabled = looking || !canHf || !repo.control.value.trim();
  };

  function show(answer) {
    clear(versions);
    for (const version of answer.versions) {
      const notes = [jt('remote.pwa.models.gigabytes', '{size} GB', { size: gigabytes(version.bytes) })];
      if (version.fits === true) notes.push(jt('remote.pwa.models.fits', 'Fits your card'));
      if (version.fits === false) notes.push(jt('remote.pwa.models.tooLarge', 'Larger than your card'));
      versions.append(optionRow(doc, {
        label: version.version_id,
        note: notes.join(' · '),
        data: { key: `version:${version.version_id}` },
        onPick: () => { void start('models.hf_download', { repo: answer.repo, version_id: version.version_id }, hfLine); },
      }));
    }
    versions.hidden = !answer.versions.length;
  }

  // Asking the site takes seconds, and the answer counts only for the address it was asked about.
  async function look() {
    const asked = repo.control.value.trim();
    looking = true;
    size();
    versions.hidden = true;
    setText(hfLine, jt('remote.pwa.models.looking', 'Looking…'));
    try {
      const answer = await screen.transport.command('models.hf_versions', { repo: asked });
      if (repo.control.value.trim() === asked) {
        setText(hfLine, answer.versions.length ? '' : screen.words.hf_not_gguf());
        show(answer);
      }
    } catch (error) {
      setText(hfLine, runProblem(error, jt, screen.words));
    }
    looking = false;
    size();
  }

  name.control.addEventListener('input', size);
  repo.control.addEventListener('input', () => {
    versions.hidden = true;
    setText(hfLine, '');
    size();
  });
  download.addEventListener('click', () => { void start('models.download', { model: name.control.value.trim() }, ollamaLine); });
  find.addEventListener('click', () => { void look(); });
}

// The Downloads card: `node` stays on the page and `paint` changes what differs, so Cancel holds still under a finger.
function createDownloads(doc, screen) {
  const { jt } = screen;
  const get = cardRow(doc, { iconName: 'plus', label: jt('remote.pwa.models.get', 'Get a model'), data: { key: 'get-model' } });
  get.addEventListener('click', () => openGetModel(doc, screen));
  const node = card(doc, [get]);
  const stoppable = (item) => !ENDED.has(item.state) && item.state !== 'cancelling';

  function build(item) {
    const row = el(doc, 'div', { className: 'rp-set', data: { download: item.key } }, [
      glyph(doc, 'arrowDown'),
      el(doc, 'span', { className: 'rp-set__t' }, [el(doc, 'span', { text: item.name }), el(doc, 'span', { className: 'rp-set__note' })]),
    ]);
    if (!stoppable(item)) return row;
    const cancel = button(doc, {
      variant: 'ghost', size: 'sm', className: 'rp-run-cancel', label: jt('remote.pwa.approval.cancel', 'Cancel'), dataset: { key: `cancel:${item.key}` },
    });
    cancel.addEventListener('click', () => {
      void screen.once(`cancel:${item.key}`, () => (item.key === 'hf'
        ? screen.send('models.hf_cancel', {}) : screen.send('models.download_cancel', { model: item.name })));
    });
    row.append(cancel);
    return row;
  }

  function paint(data) {
    const items = downloadsOf(data);
    reconcileList(node, items, {
      key: (item) => item.key, signature: (item) => JSON.stringify([item.name, stoppable(item)]), build, motion: false,
    });
    items.forEach((item, at) => setText(node.children[at].querySelector('.rp-set__note'), progressText(item, screen)));
  }

  return { node, paint };
}

module.exports = { createDownloads, downloading };
