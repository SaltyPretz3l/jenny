// new-test-file: tests/renderer-mermaid-utils.test.js is 995 lines (over the 600-line cap); this covers the new pre-render limits (assessMermaidSource in renderer-mermaid-theme-utils.js) and their renderMermaidDirect wiring.
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

function loadRendererMermaidUtils() {
  const loaderPath = require.resolve('../renderer/features/renderer-mermaid-runtime-loader');
  delete require.cache[loaderPath];
  const modulePath = require.resolve('../renderer/features/renderer-mermaid-utils');
  delete require.cache[modulePath];
  return require('../renderer/features/renderer-mermaid-utils');
}

function installDom(t) {
  const dom = new JSDOM('<!doctype html><html><head></head><body><div id="host"></div></body></html>', {
    pretendToBeVisual: true,
    url: 'http://localhost/',
  });
  const previousWindow = global.window;
  const previousDocument = global.document;
  dom.window.DOMPurify = { sanitize(markup) { return markup; } };
  global.window = dom.window;
  global.document = dom.window.document;
  t.after(() => {
    global.window = previousWindow;
    global.document = previousDocument;
    dom.window.close();
  });
  return dom;
}

function stubMermaid(dom) {
  const calls = [];
  dom.window.mermaid = {
    initialize() {},
    async render(renderId, source) {
      calls.push({ renderId, source });
      return { svg: '<svg viewBox="0 0 10 10"><g class="node"></g></svg>' };
    },
  };
  return calls;
}

function nestedSubgraphs(depth) {
  const lines = ['flowchart TD'];
  for (let i = 0; i < depth; i += 1) lines.push(`${'  '.repeat(i + 1)}subgraph S${i}`);
  lines.push('  A');
  for (let i = depth - 1; i >= 0; i -= 1) lines.push(`${'  '.repeat(i + 1)}end`);
  return lines.join('\n');
}

function edgeChart(edges) {
  const lines = ['flowchart LR'];
  for (let i = 0; i < edges; i += 1) lines.push(`  N${i} --> N${i + 1}`);
  return lines.join('\n');
}

for (const [label, build] of [
  ['a 25-level nested subgraph source', () => nestedSubgraphs(25)],
  ['a 600-edge flowchart', () => edgeChart(600)],
]) {
  test(`renderMermaidDirect never calls mermaid.render on the main thread for ${label}`, async (t) => {
    const dom = installDom(t);
    const calls = stubMermaid(dom);
    const mermaidUtils = loadRendererMermaidUtils();
    const host = dom.window.document.getElementById('host');
    const outcomes = [];

    await mermaidUtils.renderMermaidDirect(host, build(), {
      onSuccess(result) { outcomes.push(['success', result]); },
      onFailure(result) { outcomes.push(['failure', result]); },
    });

    assert.equal(calls.length, 0, 'an over-limit diagram must not reach mermaid.render');
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0][0], 'failure');
    assert.equal(outcomes[0][1].ok, false);
    assert.equal(outcomes[0][1].tooLarge, true, 'callers skip the iframe renderer too');
    assert.match(outcomes[0][1].error, /Mermaid source is shown below/);
    assert.ok(!host.querySelector('svg'));
  });
}

test('JB-309: createMermaidFrame starts no frame for an over-limit source and says why', (t) => {
  const dom = installDom(t);
  const mermaidUtils = loadRendererMermaidUtils();
  const host = dom.window.document.getElementById('host');
  const outcomes = [];
  const first = mermaidUtils.createMermaidFrame(host, edgeChart(9), {});
  assert.ok(host.querySelector('iframe'));
  const dispose = mermaidUtils.createMermaidFrame(host, nestedSubgraphs(25), { onFailure(result) { outcomes.push(result); } });
  assert.equal(host.querySelector('iframe'), null, 'the earlier diagram goes and no new frame starts');
  assert.deepEqual(outcomes.map((item) => [item.ok, item.tooLarge, item.reason]), [[false, true, 'subgraphs-too-deep']]);
  dispose();
  first();
});

test('renderMermaidDirect renders a normal 10-node flowchart through mermaid.render unchanged', async (t) => {
  const dom = installDom(t);
  const calls = stubMermaid(dom);
  const mermaidUtils = loadRendererMermaidUtils();
  const host = dom.window.document.getElementById('host');
  const source = edgeChart(9);
  let succeeded = false;

  await mermaidUtils.renderMermaidDirect(host, source, { onSuccess() { succeeded = true; } });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].source, source);
  assert.ok(succeeded);
  assert.ok(host.querySelector('svg'));
});

test('assessMermaidSource accepts a source at the length limit and rejects one char over', () => {
  const limits = require('../renderer/features/renderer-mermaid-theme-utils');
  assert.equal(limits.MAX_SOURCE_LENGTH, 50000);
  const head = 'flowchart TD\n  A[';
  const at = head + 'x'.repeat(limits.MAX_SOURCE_LENGTH - head.length - 1) + ']';
  assert.equal(at.length, 50000);
  assert.deepEqual(limits.assessMermaidSource(at), { ok: true });
  assert.deepEqual(limits.assessMermaidSource(at + ' '), { ok: false, reason: 'source-too-long' });
});

test('assessMermaidSource accepts exactly 500 edges and rejects 501', () => {
  const limits = require('../renderer/features/renderer-mermaid-theme-utils');
  assert.equal(limits.MAX_EDGES, 500);
  assert.deepEqual(limits.assessMermaidSource(edgeChart(500)), { ok: true });
  assert.deepEqual(limits.assessMermaidSource(edgeChart(501)), { ok: false, reason: 'too-many-edges' });
});

test('assessMermaidSource counts the Mermaid link operator families as edges', () => {
  const limits = require('../renderer/features/renderer-mermaid-theme-utils');
  for (const op of ['-->', '---', '-.->', '==>', '--x', '--o', '<-->', '->>', '->']) {
    const source = Array.from({ length: 501 }, () => `A ${op} B`).join('\n');
    assert.equal(limits.assessMermaidSource(source).reason, 'too-many-edges', `operator ${op}`);
  }
});

test('assessMermaidSource accepts nesting of 20 subgraphs and rejects 21', () => {
  const limits = require('../renderer/features/renderer-mermaid-theme-utils');
  assert.equal(limits.MAX_SUBGRAPH_DEPTH, 20);
  assert.deepEqual(limits.assessMermaidSource(nestedSubgraphs(20)), { ok: true });
  assert.deepEqual(limits.assessMermaidSource(nestedSubgraphs(21)), { ok: false, reason: 'subgraphs-too-deep' });
});

test('assessMermaidSource measures depth, not subgraph count: sequential subgraphs and ends reset depth', () => {
  const limits = require('../renderer/features/renderer-mermaid-theme-utils');
  const lines = ['flowchart TD'];
  for (let i = 0; i < 40; i += 1) lines.push(`  subgraph S${i}`, `    N${i}`, '  end');
  assert.deepEqual(limits.assessMermaidSource(lines.join('\n')), { ok: true });
});

test('assessMermaidSource passes a normal 10-node flowchart and tolerates empty or non-string input', () => {
  const limits = require('../renderer/features/renderer-mermaid-theme-utils');
  assert.deepEqual(limits.assessMermaidSource(edgeChart(9)), { ok: true });
  assert.deepEqual(limits.assessMermaidSource(''), { ok: true });
  assert.deepEqual(limits.assessMermaidSource(null), { ok: true });
});

test('assessMermaidSource counts a labelled link (`A -- text --> B`) once, not twice', () => {
  const limits = require('../renderer/features/renderer-mermaid-theme-utils');
  const labelled = (n, open, close) => ['flowchart LR']
    .concat(Array.from({ length: n }, (_, i) => `A${i} ${open} label ${i} ${close} B${i}`)).join('\n');
  assert.deepEqual(limits.assessMermaidSource(labelled(500, '--', '-->')), { ok: true });
  assert.deepEqual(limits.assessMermaidSource(labelled(500, '==', '==>')), { ok: true });
  assert.deepEqual(limits.assessMermaidSource(labelled(501, '--', '-->')), { ok: false, reason: 'too-many-edges' });
});

test('assessMermaidSource counts dotted labelled links once and measures `;`-separated subgraphs', () => {
  const limits = require('../renderer/features/renderer-mermaid-theme-utils');
  const dotted = ['flowchart LR'].concat(Array.from({ length: 500 }, (_, i) => `A${i} -. label .-> B${i}`)).join('\n');
  assert.deepEqual(limits.assessMermaidSource(dotted), { ok: true });
  assert.deepEqual(limits.assessMermaidSource(dotted + '\nX -.-> Y'), { ok: false, reason: 'too-many-edges' });
  const oneLine = 'flowchart LR; ' + Array.from({ length: 21 }, (_, i) => `subgraph s${i}`).join('; ');
  assert.deepEqual(limits.assessMermaidSource(oneLine), { ok: false, reason: 'subgraphs-too-deep' });
});
