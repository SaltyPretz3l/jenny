'use strict';

// Models and Jenny's engine from a phone with Full control (row 277, G15): what is loaded, every model the PC has, and
// what is downloading. A load or a restart takes minutes, so the PC answers at once and the page reads on.
const {
  el, field, setText,
} = require('../remote-dom');
const { openSheet } = require('../remote-overlay');
const {
  card, cardRow, optionRow, statusLine, glyph,
} = require('../remote-places');
const { reconcileList } = require('../remote-list');
const { sprite } = require('../remote-sprite');
const {
  createRunScreen, confirmSheet, actionRow, grey,
} = require('./run-parts');
const { createDownloads, downloading } = require('./model-download');

const SEARCH_ABOVE = 12;
// What one open screen keeps between reads: its own part of the page, and the open sheet that follows them.
const pages = new WeakMap();

function wordsOf(jt) {
  const forceLocal = () => jt('remote.pwa.models.forceLocal', 'Force local is on, so nothing can be downloaded.');
  return {
    engine_busy: () => jt('remote.pwa.models.engineBusyNow', "Jenny's engine is busy. Try again in a moment."),
    model_unavailable: () => jt('remote.pwa.models.unavailable', 'Not available right now.'),
    not_a_local_model: () => jt('remote.pwa.models.localOnly', 'Only a model on your PC can be the default.'),
    local_only: forceLocal,
    hf_local_only: forceLocal,
    bad_model_name: () => jt('remote.pwa.models.badName', 'That is not a model name.'),
    not_running: () => jt('remote.pwa.work.notRunning', 'It had already finished.'),
    hf_invalid_repo: () => jt('remote.pwa.models.badRepo', 'That is not a Hugging Face address.'),
    hf_not_found: () => jt('remote.pwa.models.hfNotFound', 'Hugging Face has no such page, or it is private.'),
    hf_gated: () => jt('remote.pwa.models.hfGated', 'That model needs an agreement on Hugging Face first.'),
    hf_too_large: () => jt('remote.pwa.models.hfTooLarge', 'That page has too many files to list.'),
    hf_busy: () => jt('remote.pwa.models.hfBusy', 'Another download is running.'),
    hf_exists: () => jt('remote.pwa.models.exists', 'That model is already on your PC.'),
    hf_library_full: () => jt('remote.pwa.models.libraryFull', 'Your model library is full. Remove one on your PC.'),
    hf_no_space: () => jt('remote.pwa.models.noSpace', 'There is not enough space on your PC.'),
    hf_not_gguf: () => jt('remote.pwa.models.noFile', 'That page has no model file Jenny can run.'),
    hf_no_checksum: () => jt('remote.pwa.models.noChecksum', 'Jenny cannot check that file, so she will not download it.'),
    hf_folder_rejected: () => jt('remote.pwa.models.badFolder', 'Your PC cannot use its download folder.'),
    hf_name_taken: () => jt('remote.pwa.models.nameTaken', 'A model with that name is already on your PC.'),
    hf_unknown_version: () => jt('remote.pwa.models.unknownVersion', 'That version is no longer there. Find it again.'),
    download: () => jt('remote.pwa.models.siteSilent', 'The site did not answer.'),
  };
}

const inUseText = (jt) => jt('remote.pwa.models.inUse', 'In use');
const labelOf = (data, id) => data.models.find((model) => model.id === id)?.label || id;
const heading = (doc, text) => el(doc, 'h2', { className: 'rp-subhead', text });

function jobText(data, jt) {
  const { action, model } = data.job;
  if (action === 'unload') return jt('remote.pwa.models.unloading', 'Unloading…');
  if (action === 'restart') return jt('remote.pwa.models.restarting', 'Restarting…');
  return jt('remote.pwa.models.loading', 'Loading {model}…', { model: labelOf(data, model) });
}

function failedText(reason, jt) {
  if (reason === 'busy') return jt('remote.pwa.models.replyBusy', 'Jenny is busy with a reply. Try again when it ends.');
  if (reason === 'needs_key') return jt('remote.pwa.models.needsKey', 'That model needs a key, which you add on your PC.');
  return jt('remote.pwa.models.failed', 'It did not work. Your PC may know more.');
}

function askRestart(screen) {
  const { jt } = screen;
  confirmSheet(screen, {
    title: jt('remote.pwa.models.restartAsk', 'Restart the engine?'),
    note: jt('remote.pwa.models.restartNote', 'A reply that is running stops.'),
    yes: jt('remote.pwa.models.restart', 'Restart'),
    no: jt('remote.pwa.approval.cancel', 'Cancel'),
    keys: ['restart-go', 'restart-cancel'],
    variant: 'primary',
    run: (line) => screen.send('models.restart_engine', {}, { line }),
  });
}

function inUse(doc, data, screen) {
  const { jt } = screen;
  const running = data.job.state === 'running';
  const rows = [el(doc, 'div', { className: 'rp-set' }, [
    glyph(doc, 'chip'),
    el(doc, 'span', { className: 'rp-set__t' }, [
      data.current ? labelOf(data, data.current) : jt('remote.pwa.models.none', 'No model is loaded'),
      data.job.state === 'failed' ? el(doc, 'span', { className: 'rp-set__note', text: failedText(data.job.reason, jt) }) : null,
    ]),
  ])];
  if (running) {
    rows.push(el(doc, 'div', { className: 'rp-set', data: { role: 'job' } }, [
      el(doc, 'span', { className: 'rp-set__ico' }, [sprite(doc, 'think')]),
      el(doc, 'span', { className: 'rp-set__t', text: jobText(data, jt) }),
    ]));
  }
  const unload = actionRow(doc, {
    iconName: 'stop',
    label: jt('remote.pwa.models.unload', 'Unload'),
    key: 'unload',
    onTap: () => { void screen.once('unload', () => screen.send('models.unload', {})); },
  });
  grey(unload, running || !data.current);
  const restart = cardRow(doc, { iconName: 'redo', label: jt('remote.pwa.models.restartEngine', "Restart Jenny's engine"), data: { key: 'restart' } });
  restart.addEventListener('click', () => askRestart(screen));
  grey(restart, running);
  return [heading(doc, inUseText(jt)), card(doc, [...rows, unload, restart])];
}

function setNote(row, text) {
  const words = row.querySelector('.rp-opt__t');
  const note = words.querySelector('.rp-opt__note') || words.appendChild(el(row.ownerDocument, 'span', { className: 'rp-opt__note' }));
  setText(note, text);
}

function openModel(doc, screen, page, id) {
  const { jt } = screen;
  const line = statusLine(doc);
  let sheet = null;
  const pick = (operation) => screen.once('model', async () => {
    if (await screen.send(operation, { model: id }, { line })) sheet.close();
  });
  const load = optionRow(doc, { label: jt('remote.pwa.models.load', 'Load it'), data: { key: 'model-load' }, onPick: () => { void pick('models.load'); } });
  const preferred = optionRow(doc, {
    label: jt('remote.pwa.models.makeDefault', 'Make it the default'), data: { key: 'model-default' }, onPick: () => { void pick('models.set_default'); },
  });

  function update(data) {
    const model = data.models.find((entry) => entry.id === id);
    if (!model) { sheet.close(); return; }
    const missing = model.available ? '' : screen.words.model_unavailable();
    const busy = data.job.state === 'running' ? jt('remote.pwa.models.engineBusy', "Jenny's engine is busy.") : '';
    const already = data.default_model === id ? jt('remote.pwa.models.isDefault', 'Already the default.') : '';
    for (const [row, why] of [[load, missing || busy], [preferred, missing || already]]) {
      row.disabled = Boolean(why);
      setNote(row, why);
    }
  }

  sheet = openSheet(doc, screen.host(), {
    title: labelOf(screen.data(), id), children: [card(doc, [load, preferred]), line], onClose: () => { page.follow = null; },
  });
  page.follow = update;
  update(screen.data());
}

function modelRow(doc, screen, page, id) {
  const row = cardRow(doc, { iconName: 'chip', label: '', data: { key: `model:${id}` } });
  row.querySelector('.rp-set__t').append(el(doc, 'span'), el(doc, 'span', { className: 'rp-set__note' }));
  row.addEventListener('click', () => openModel(doc, screen, page, id));
  return row;
}

function paintModel(row, model, data, jt) {
  const [name, note] = row.querySelector('.rp-set__t').children;
  const current = model.id === data.current;
  setText(name, model.label);
  setText(note, model.id === data.default_model ? jt('remote.pwa.models.isNewDefault', 'Default for new chats') : '');
  setText(row.querySelector('.rp-set__v'), current ? inUseText(jt) : '');
  if (current) row.setAttribute('aria-current', 'true'); else row.removeAttribute('aria-current');
  row.toggleAttribute('data-off', !model.available);
}

// The models and the downloads stay on the page under what is drawn anew at each read: the search field keeps its text
// and the focus only if it is never taken out.
function createPage(doc, screen) {
  const { jt } = screen;
  const page = { follow: null };
  const words = jt('remote.pwa.models.search', 'Search models');
  const search = field(doc, { id: 'rp-model-search', ariaLabel: words, placeholder: words, spellcheck: false });
  const searchBox = el(doc, 'div', { className: 'rp-run-search' }, [search.root]);
  const list = card(doc, []);
  const none = el(doc, 'p', { className: 'rp-note rp-notice' });
  const downloads = createDownloads(doc, screen);

  function paint(data) {
    const long = data.models.length > SEARCH_ABOVE;
    searchBox.hidden = !long;
    const query = long ? search.control.value.trim().toLowerCase() : '';
    const shown = data.models.filter((model) => model.label.toLowerCase().includes(query));
    reconcileList(list, shown, {
      key: (model) => model.id, signature: () => '', motion: false, build: (model) => modelRow(doc, screen, page, model.id),
    });
    shown.forEach((model, at) => paintModel(list.children[at], model, data, jt));
    list.hidden = !shown.length;
    let empty = '';
    if (!shown.length) {
      empty = data.models.length ? jt('remote.pwa.models.noMatch', 'No model matches.') : jt('remote.pwa.models.noModels', 'No models on your PC.');
    }
    setText(none, empty);
    downloads.paint(data);
    page.follow?.(data);
  }

  search.control.addEventListener('input', () => paint(screen.data()));
  return Object.assign(page, {
    paint,
    node: el(doc, 'div', {}, [
      heading(doc, jt('remote.pwa.run.models', 'Models')), searchBox, list, none,
      heading(doc, jt('remote.pwa.models.downloads', 'Downloads')), downloads.node,
    ]),
  });
}

function draw(doc, data, screen) {
  let page = pages.get(screen);
  if (!page) {
    page = createPage(doc, screen);
    pages.set(screen, page);
  }
  const scroller = screen.host().firstElementChild;
  if (page.node.parentNode !== scroller) scroller.append(page.node);
  page.paint(data);
  return inUse(doc, data, screen);
}

const createModelsView = createRunScreen({
  operation: 'models.status',
  draw,
  busy: (data) => data.job.state === 'running' || downloading(data),
  wordsOf,
});

module.exports = { createModelsView };
