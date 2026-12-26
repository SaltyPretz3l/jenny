'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const {
  BOOT_LOCALE_CHANNEL,
  BOOT_LOCALE_GLOBAL,
  exposeBootLocale,
} = require('../services/boot-locale-bridge');
const {
  MAX_CATALOG_BYTES,
  createBootLocaleChannel,
  getBootLocaleChannel,
} = require('../services/main/boot-locale');
const { readCatalogStrings } = require('../services/i18n-main');

function fakePreload(reply) {
  const exposed = {};
  const calls = [];
  return {
    exposed,
    calls,
    contextBridge: { exposeInMainWorld(name, value) { exposed[name] = value; } },
    ipcRenderer: {
      sendSync(channel) {
        calls.push(channel);
        if (reply instanceof Error) throw reply;
        return reply;
      },
    },
  };
}

test('the preload makes no request for an English or unprojected window', () => {
  for (const search of ['', '?jennyUiLanguage=en', '?jennyUiLanguage=en-GB', '?parent=app']) {
    const preload = fakePreload({ tag: 'de', catalogJson: '{}' });
    assert.equal(exposeBootLocale({ ...preload, search }), null, search);
    assert.deepEqual(preload.calls, [], search);
    assert.deepEqual(preload.exposed, {}, search);
  }
});

test('the preload asks once and exposes a frozen catalog for a non-English window', () => {
  const preload = fakePreload({ tag: 'de', catalogJson: '{"greeting":"Hallo"}', extra: 'dropped' });
  const payload = exposeBootLocale({ ...preload, search: '?jennyUiLanguage=de' });
  assert.deepEqual(preload.calls, [BOOT_LOCALE_CHANNEL]);
  assert.deepEqual(payload, { tag: 'de', catalogJson: '{"greeting":"Hallo"}' });
  assert.equal(Object.isFrozen(payload), true);
  assert.equal(preload.exposed[BOOT_LOCALE_GLOBAL], payload);
});

test('the preload exposes nothing for a refused, malformed or failed reply', () => {
  for (const reply of [null, {}, { tag: 'de' }, { tag: 'de', catalogJson: {} }, new Error('ipc')]) {
    const preload = fakePreload(reply);
    assert.equal(exposeBootLocale({ ...preload, search: '?jennyUiLanguage=de' }), null);
    assert.deepEqual(preload.exposed, {});
  }
});

function fakeContents(id) {
  const contents = new EventEmitter();
  contents.id = id;
  return contents;
}

function channelWith(readCatalog) {
  const ipcMain = new EventEmitter();
  const reads = [];
  const channel = createBootLocaleChannel({
    ipcMain,
    readCatalog: (tag, options) => {
      reads.push({ tag, options });
      return readCatalog(tag, options);
    },
  });
  const ask = (sender) => {
    const event = { sender };
    ipcMain.emit(BOOT_LOCALE_CHANNEL, event);
    return event;
  };
  return { ipcMain, channel, reads, ask };
}

test('main answers only the prepared, authorized window, from one cached read', () => {
  const { channel, reads, ask } = channelWith(() => ({ greeting: 'Hallo' }));
  const contents = fakeContents(7);
  const authorized = [];
  const payload = channel.prepare(contents, 'DE-at', (event, meta) => {
    authorized.push(meta.methodPath);
    return event.sender === contents;
  });

  assert.deepEqual(payload, { tag: 'de', catalogJson: '{"greeting":"Hallo"}' });
  assert.equal(ask(contents).returnValue, payload);
  assert.deepEqual(authorized, [BOOT_LOCALE_CHANNEL]);
  assert.equal(ask(fakeContents(8)).returnValue, null, 'an unprepared sender gets null');

  channel.prepare(fakeContents(9), 'de', () => true);
  assert.equal(reads.length, 1, 'one read per tag');
  assert.equal(reads[0].options.maxBytes, MAX_CATALOG_BYTES);
});

test('main always sets the reply, null when refused, English, unknown or failing', () => {
  const { channel, ask } = channelWith((tag) => (tag === 'fr' ? null : { a: 'b' }));
  const refused = fakeContents(1);
  channel.prepare(refused, 'de', () => false);
  assert.equal(ask(refused).returnValue, null);

  const throwing = fakeContents(2);
  channel.prepare(throwing, 'de', () => { throw new Error('boom'); });
  const event = ask(throwing);
  assert.ok(Object.prototype.hasOwnProperty.call(event, 'returnValue'));
  assert.equal(event.returnValue, null);

  for (const tag of ['en', 'xx', '', null, 'fr']) {
    const contents = fakeContents(10);
    assert.equal(channel.prepare(contents, tag, () => true), null, String(tag));
    assert.equal(ask(contents).returnValue, null, String(tag));
  }
  assert.equal(channel.prepare(null, 'de', () => true), null);
  assert.equal(channel.prepare(fakeContents(11), 'de', null), null);
});

test('a destroyed window loses its binding and dispose removes the handler', () => {
  const { ipcMain, channel, ask } = channelWith(() => ({ a: 'b' }));
  const contents = fakeContents(3);
  channel.prepare(contents, 'ja', () => true);
  contents.emit('destroyed');
  assert.equal(ask(contents).returnValue, null);
  assert.equal(ipcMain.listenerCount(BOOT_LOCALE_CHANNEL), 1);
  channel.dispose();
  assert.equal(ipcMain.listenerCount(BOOT_LOCALE_CHANNEL), 0);
});

test('one channel per ipcMain, however many windows are created', () => {
  const ipcMain = new EventEmitter();
  const first = getBootLocaleChannel({ ipcMain });
  assert.equal(getBootLocaleChannel({ ipcMain }), first);
  assert.equal(ipcMain.listenerCount(BOOT_LOCALE_CHANNEL), 1);
  assert.equal(getBootLocaleChannel({ ipcMain: null }), null);
  first.dispose();
});

test('the shipped catalogs read within the cap and an oversized file is refused', () => {
  for (const tag of ['ar', 'de', 'zh-CN', 'qps-ploc']) {
    const strings = readCatalogStrings(tag, { maxBytes: MAX_CATALOG_BYTES });
    assert.ok(strings && Object.keys(strings).length > 1000, tag);
  }
  const big = JSON.stringify({ key: 'x'.repeat(64) });
  assert.equal(readCatalogStrings('de', { readFileSync: () => big, maxBytes: 16 }), null);
  assert.deepEqual({ ...readCatalogStrings('de', { readFileSync: () => big, maxBytes: 1024 }) }, { key: 'x'.repeat(64) });
});
