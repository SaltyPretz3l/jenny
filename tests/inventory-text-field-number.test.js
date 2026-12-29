'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const textField = require('../renderer/inventory/text-field');

test('text-field renders a number input with min, max and step (Runtime limits form)', () => {
  const dom = new JSDOM(`<div>${textField({ id: 'limit', label: 'Programs at once', type: 'number', min: 0, max: 64, step: 1, value: 2 })}</div>`);
  const input = dom.window.document.querySelector('input');
  assert.equal(input.type, 'number');
  assert.equal(input.getAttribute('min'), '0');
  assert.equal(input.getAttribute('max'), '64');
  assert.equal(input.getAttribute('step'), '1');
  assert.equal(input.getAttribute('inputmode'), 'numeric');
  assert.equal(input.value, '2');
  assert.equal(input.hasAttribute('dir'), false, 'numbers are not bidi text');
  dom.window.close();
});

test('number bounds are ignored for text fields and unknown types still fall back to text', () => {
  const dom = new JSDOM(`<div>${textField({ id: 'a', label: 'A', min: 1, step: 1 })}${textField({ id: 'b', label: 'B', type: 'date' })}</div>`);
  const [a, b] = dom.window.document.querySelectorAll('input');
  assert.equal(a.type, 'text');
  assert.equal(a.hasAttribute('min'), false);
  assert.equal(a.hasAttribute('inputmode'), false);
  assert.equal(b.type, 'text');
  dom.window.close();
});

test('a multiline value that starts with a line break keeps it through the HTML parser', () => {
  const dom = new JSDOM(`<div>${textField({ id: 'pad', label: 'Pad', multiline: true, value: '\n\nbody' })}${textField({ id: 'plain', label: 'Plain', multiline: true, value: 'body' })}</div>`);
  assert.equal(dom.window.document.getElementById('pad').value, '\n\nbody');
  assert.equal(dom.window.document.getElementById('plain').value, 'body');
  assert.match(textField({ id: 'plain', label: 'Plain', multiline: true, value: 'body' }), />body<\/textarea>/);
});

test('a one-value-per-line field says which line carries a stray space and removes it on request', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dom = new JSDOM(`<div>${textField({ id: 'args', label: 'Arguments', multiline: true, edgeSpaces: 'lines', value: '-u \nserver.py' })}</div>`);
  const doc = dom.window.document;
  textField.initEdgeSpaceHandlers(doc);
  textField.initEdgeSpaceHandlers(doc);
  const area = doc.getElementById('args');
  const note = doc.querySelector('[data-inv-edge-note]');
  const type = (value) => { area.value = value; area.dispatchEvent(new dom.window.Event('input', { bubbles: true })); };
  assert.equal(note.hidden, false, 'a saved value is checked as soon as the field opens');
  assert.match(note.textContent, /Line 1 ends with a space/);
  note.querySelector('button').click();
  assert.equal(area.value, '-u\nserver.py');
  assert.equal(note.hidden, true);
  type('--title My ');
  t.mock.timers.tick(300);
  assert.equal(note.hidden, true, 'the space between two words being typed raises nothing');
  type('--title My App');
  t.mock.timers.tick(1000);
  assert.equal(note.hidden, true, 'a space inside a value is part of it');
  type('-u\u00a0\n\n  server.py');
  t.mock.timers.tick(1000);
  assert.match(note.textContent, /Lines 1, 3 have extra spaces/);
  type('-u');
  assert.equal(note.hidden, true, 'a fixed value clears the note at once');
  dom.window.close();
});

test('an environment field checks what follows the first equals sign, and other fields get no check', (t) => {
  const dom = new JSDOM(`<div>${textField({ id: 'env', multiline: true, edgeSpaces: 'env', value: 'A=1\nB= two = 2' })}${textField({ id: 'notes', multiline: true, value: 'x ' })}</div>`);
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  textField.initEdgeSpaceHandlers(doc);
  assert.equal(doc.querySelectorAll('[data-inv-edge-note]').length, 1);
  assert.match(doc.querySelector('[data-inv-edge-note]').textContent, /Line 2 has a space before its value/);
  doc.querySelector('[data-inv-edge-fix]').click();
  assert.equal(doc.getElementById('env').value, 'A=1\nB=two = 2');
});
