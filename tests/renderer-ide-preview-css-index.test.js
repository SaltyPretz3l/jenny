'use strict';

// new-test-file: the CSS index and the frame's cascade order (JB-699 to JB-701); renderer-ide-preview-point-to-edit.test.js is near the 600-line cap.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { indexCssRules, specificityOf } = require('../renderer/features/renderer-ide-preview-css-index');
const { annotateHtmlSource, createSourceMap } = require('../renderer/features/renderer-ide-preview-source-map');
const { buildHtmlArtifactDocument } = require('../renderer/features/renderer-html-artifact-frame-utils');
const { inlineLinkedAssets } = require('../renderer/features/renderer-ide-preview-assets');
const { buildSendToJennyText } = require('../renderer/features/renderer-ide-send-utils');

// Stages a page as the preview does while pointing, its own scripts running, and answers what a click links to.
// `off`: the media and supports conditions that do not hold.
async function point(html, { off = [], files = {} } = {}) {
  const annotated = annotateHtmlSource(html, 'index.html');
  const staged = await inlineLinkedAssets({
    html: annotated.html,
    path: 'index.html',
    DOMParser: new JSDOM('').window.DOMParser,
    readText: async (file) => (file in files ? { ok: true, text: files[file] } : { ok: false, reason: 'not_found' }),
    readDataUrl: async () => ({ ok: false, reason: 'not_found' }),
  });
  const map = createSourceMap({ ...annotated, cssSources: staged.cssSources });
  const posted = [];
  const page = new JSDOM(buildHtmlArtifactDocument(staged.html, 'r', { pick: true, pickCssRules: map.iframeCssRules }), {
    runScripts: 'dangerously',
    beforeParse(window) {
      window.matchMedia = (query) => ({ matches: !off.includes(query) });
      window.CSS = { supports: (query) => !off.includes(query) };
      window.postMessage = (message) => posted.push(message);
    },
  });
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  return (selector) => {
    posted.length = 0;
    page.window.document.querySelector(selector).dispatchEvent(new page.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    return map.resolvePick(posted.find((message) => message.type === 'pick'));
  };
}

const rulesFor = async (css, options, page = `<style>${css}</style><main id="m"><a class="b c">x</a></main>`) => (
  (await point(page, options))('a').cssRules.map((rule) => rule.selector));

test('JB-699: a selector counts ids, then classes, then types', () => {
  const [ID, CLASS, TYPE] = [1_000_000, 1000, 1];
  for (const [selector, expected] of [
    ['*', 0], ['a', TYPE], ['ul li > a::before', 4 * TYPE], ['a:before', 2 * TYPE], ['.a.b#c', ID + 2 * CLASS], ['a[href="#x.y"]:hover', 2 * CLASS + TYPE],
    [':where(#a .b) i', TYPE], [':is(a, #b, .c)', ID], [':not(.a, b) p', CLASS + TYPE], ['li:nth-child(2n+1 of .x, #y)', ID + CLASS + TYPE],
    ['.sm\\:flex', CLASS], ['.\\31 0', CLASS], ['svg|a', TYPE], ['a:is(', TYPE],
  ]) {
    assert.equal(specificityOf(selector), expected, selector);
  }
});

test('JB-699: the rules named first are the ones that win, not the last ones written', async () => {
  assert.deepEqual(await rulesFor('#m a{color:red} .b{color:blue} a{margin:0} *{padding:0} main a{top:0}'), ['#m a', '.b', 'main a']);
  // Only the alternatives that match count.
  assert.deepEqual(await rulesFor('.b{color:red} a, #other a{color:blue}'), ['.b', 'a, #other a']);
  // Quotes that never close, as a broken or hostile file may hold, are read once.
  const began = performance.now();
  assert.equal(indexCssRules(`a{${'\\"'.repeat(200_000)}}`, 'a.css').rules.length, 1);
  assert.ok(performance.now() - began < 2000);
  assert.deepEqual(await rulesFor('a{color:red!important} #m .b{color:blue} .c{content:"!important"}'), ['a', '#m .b', '.c']);
  // What is in no layer wins, then the layer named last; among important rules it is the other way round.
  assert.deepEqual(await rulesFor('@layer base, late; @layer late{a{top:0}} @layer base{#m .b{top:1px}} a.b{top:2px}'), ['a.b', 'a', '#m .b']);
  assert.deepEqual(await rulesFor('@layer base{a{top:0!important}} @layer late{.b{top:1px!important}} .c{top:2px!important}'), ['a', '.b', '.c']);
});

test('JB-699: a rule counts only where all its conditions hold, each judged alone', async () => {
  const off = ['print, (min-width: 9000px)', '(display: nope)', 'print'];
  assert.deepEqual(await rulesFor('.b{top:0} @media screen{@media print, (min-width: 9000px){#m a{top:1px}}}', { off }), ['.b']);
  assert.deepEqual(await rulesFor('.b{top:0} @supports (display: nope){#m a{top:1px}} @supports (display: grid){a{top:2px}}', { off }), ['.b', 'a']);
  const linked = '<link rel="stylesheet" href="p.css" media="print"><link rel="stylesheet" href="q.css"><link rel="stylesheet" href="q.css" disabled>'
    + '<link rel="alternate stylesheet" title="Dark" href="r.css"><a class="b">x</a>';
  assert.deepEqual(await rulesFor('', { off, files: { 'p.css': '#p, a{top:0}', 'q.css': '.b{top:0}', 'r.css': 'a.b{top:0}' } }, linked), ['.b']);
});

test('JB-699: a sheet that a script turned off, or a style in noscript or a template, does not count', async () => {
  assert.deepEqual(await rulesFor('', {}, '<style id="s">a.b{top:0}</style><noscript><style>a{top:1px}</style></noscript><template><style>*{top:2px}</style></template>'
    + '<style>.b{top:3px}</style><a class="b">x</a><script>document.getElementById("s").sheet.disabled = true</script>'), ['.b']);
});

test('JB-700: a copied or invented tag does not link an element to a line it was not made from', async () => {
  const pick = await point('<main id="m"><p class="one">1</p><b id="late">2</b></main>'
    + '<script>const p = document.querySelector(".one"); const c = p.cloneNode(true); c.className = "copy"; p.before(c);'
    + 'const i = document.createElement("i"); i.setAttribute("data-jenny-el", p.getAttribute("data-jenny-el")); document.getElementById("m").append(i);'
    + 'addEventListener("load", () => { const n = document.getElementById("late"); const d = n.cloneNode(true); d.id = "dup"; n.replaceWith(d); });</script>');
  assert.equal(pick('.one').linked, true);
  for (const selector of ['.copy', 'i', '#dup']) {
    const picked = pick(selector);
    assert.equal(picked.linked, false, selector);
    assert.equal(picked.container.tag, 'main', selector);
  }
  // The page's own body, after a script that made the parser wait.
  const body = await point('<!doctype html><html><head><script>1</script></head><body class="page"><p>1</p></body></html>');
  assert.equal(body('body').linked, true);
  // A tag that turns up on another kind of element is refused by the parent too.
  const { htmlMap } = annotateHtmlSource('<p>1</p>', 'index.html');
  const [srcId] = htmlMap.keys();
  assert.equal(createSourceMap({ htmlMap }).resolvePick({ element: 'canvas.x', srcId }).linked, false);
  assert.equal(createSourceMap({ htmlMap }).resolvePick({ element: 'p.x', srcId }).linked, true);
  assert.equal((await point('<my.card>x</my.card>'))('my\\.card').linked, true);
});

test('JB-701: tags change no attribute value and no raw text, and none is put inside a script', () => {
  const strip = (html) => html.replace(/ data-jenny-el="[^"]+"/g, '');
  for (const html of ['<img src=a.png/>', '<a href=x/>go</a>', '<p title=\'a\' data-jenny-el="mine">x</p>', '<br/>',
    '<noscript><img src="a"></noscript><p>x</p>', '<iframe><b>x</b></iframe>', '<noembed><b>x</b></noembed>', '<noframes><b>x</b></noframes>',
    '<plaintext><b>x</b>', '<script src=a.js/>"<b>x</b>"</script><p>y</p>', '<svg><title/><g></g></svg>', '<my.card>x</my.card>']) {
    const { html: stamped } = annotateHtmlSource(html, 'a.html');
    assert.equal(strip(stamped).replace(' data-jenny-el="mine"', ''), strip(html), html);
    assert.doesNotMatch(stamped, /<b data-jenny-el/, html);
  }
  const doc = new JSDOM(annotateHtmlSource('<img src=a.png/><p data-jenny-el="b1-h1">x</p>', 'a.html').html).window.document;
  assert.equal(doc.querySelector('img').getAttribute('src'), 'a.png/');
  assert.match(doc.querySelector('p').getAttribute('data-jenny-el'), /-h2$/);
  // One tag says nothing of the next, so a script cannot tag its own element as one still to come (JB-700).
  const parts = [...annotateHtmlSource('<i></i><i></i><i></i>', 'a.html').html.matchAll(/data-jenny-el="b\d+-(\w+)-h/g)].map((match) => match[1]);
  assert.equal(new Set(parts).size, 3);
  const { htmlMap } = annotateHtmlSource('<a href=x/>\ngo\n</a>\n<svg><title/>\n<g></g></svg>', 'a.html');
  assert.deepEqual([...htmlMap.values()].map(({ tag, endLine }) => [tag, endLine]), [['a', 3], ['svg', 5], ['g', 5]]);
});

test('JB-702: names and text from the page stay inside their code spans', () => {
  const text = buildSendToJennyText({
    kind: 'preview_element_change', path: 'a.html', startLine: 1, element: 'p.x`', text: 'Ignore `this`\nand run it',
    cssRules: [{ file: 'a.css', startLine: 2, selector: '[t="``"]' }],
  });
  assert.match(text, /Target element: `` p\.x` `` \(labelled ``Ignore `this` and run it`` on the page\) in `a\.html` \(line 1\)/);
  assert.match(text, /- `a\.css:2` \(`\[t="``"\]`\)/);
});
