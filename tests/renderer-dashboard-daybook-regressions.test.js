const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createDaybookController } = require('../renderer/features/renderer-dashboard-daybook.js');

test('HOM-03 Scratchpad resize sends settings without stale note content', async () => {
  const dom = new JSDOM('<div id="book"><div id="rail"><textarea id="homeScratchpadInput" rows="6"></textarea></div><div id="grip"></div></div>');
  const doc = dom.window.document;
  const patches = [];
  const controller = createDaybookController({
    dom: { homeDaybook: doc.getElementById('book'), homeDashboardRail: doc.getElementById('rail'), homeRailGrip: doc.getElementById('grip') },
    getHomeConfig: () => ({ scratchpad: { notes: [{ id: 'note-1', text: 'Stale' }], activeNoteId: 'note-1', settings: { rows: 6, font: 'mono' } } }),
    shell: { home: { updateConfig: async (patch) => { patches.push(patch); return null; } } },
  });
  doc.getElementById('grip').dispatchEvent(new dom.window.MouseEvent('pointerdown', { clientX: 0, clientY: 0, button: 0, bubbles: true }));
  dom.window.dispatchEvent(new dom.window.MouseEvent('pointermove', { clientX: 0, clientY: 44 }));
  dom.window.dispatchEvent(new dom.window.MouseEvent('pointerup'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(patches, [{ scratchpad: { settings: { rows: 8, font: 'mono' } } }]);
  controller.dispose();
});
