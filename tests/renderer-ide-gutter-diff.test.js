'use strict';
// The pure HEAD-vs-buffer line diff behind the gutter change-bars
// (renderer/features/renderer-ide-gutter-diff.js): the Myers core and its guards, and
// how the change blocks classify into gutter regions.

const test = require('node:test');
const assert = require('node:assert/strict');

const { diffCore, diffChangeBlocks, untrackedBlocks, diffLineRegions, splitLines } = require('../renderer/features/renderer-ide-gutter-diff');

function referenceLcsLength(a, b) {
  const rows = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      rows[i][j] = a[i - 1] === b[j - 1]
        ? rows[i - 1][j - 1] + 1
        : Math.max(rows[i - 1][j], rows[i][j - 1]);
    }
  }
  return rows[a.length][b.length];
}

function assertScriptReconstructs(a, b, ops, label) {
  const output = [];
  let aIndex = 0;
  let bIndex = 0;
  for (const op of ops) {
    if (op === 'equal') {
      assert.ok(aIndex < a.length && bIndex < b.length, `${label}: equal must consume both sides`);
      assert.equal(a[aIndex], b[bIndex], `${label}: equal must pair matching lines`);
      output.push(a[aIndex]);
      aIndex += 1;
      bIndex += 1;
    } else if (op === 'delete') {
      assert.ok(aIndex < a.length, `${label}: delete must consume an old line`);
      aIndex += 1;
    } else if (op === 'insert') {
      assert.ok(bIndex < b.length, `${label}: insert must consume a new line`);
      output.push(b[bIndex]);
      bIndex += 1;
    } else {
      assert.fail(`${label}: unknown op ${String(op)}`);
    }
  }
  assert.equal(aIndex, a.length, `${label}: script must consume all old lines`);
  assert.equal(bIndex, b.length, `${label}: script must consume all new lines`);
  assert.deepEqual(output, b, `${label}: script must reconstruct the new lines`);
}

function createSeededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
}

// ── Pure diff: splitLines ──

test('splitLines normalizes CRLF/CR to LF and keeps the trailing-newline marker', () => {
  assert.deepEqual(splitLines('a\r\nb\rc\nd'), ['a', 'b', 'c', 'd']);
  assert.deepEqual(splitLines('a\nb\n'), ['a', 'b', '']);
  assert.deepEqual(splitLines(''), ['']);
  assert.deepEqual(splitLines(null), ['']);
});

test('diffCore scripts reconstruct the target and have an optimal equal count', () => {
  const random = createSeededRandom(0x5eed1234);
  for (let pair = 0; pair < 256; pair += 1) {
    const a = Array.from({ length: random() % 9 }, () => `line-${random() % 5}`);
    const b = Array.from({ length: random() % 9 }, () => `line-${random() % 5}`);
    const ops = diffCore(a, b);
    const label = `seeded pair ${pair}`;
    assertScriptReconstructs(a, b, ops, label);
    assert.equal(
      ops.filter((op) => op === 'equal').length,
      referenceLcsLength(a, b),
      `${label}: equal count must match the reference LCS`
    );
  }
});

test('diffCore keeps 1,999 equal lines around one change in a 2,000-line core', () => {
  const a = new Array(2000).fill('same');
  const b = a.slice();
  b[1000] = 'changed';
  const ops = diffCore(a, b);
  assertScriptReconstructs(a, b, ops, 'large changed core');
  assert.equal(ops.filter((op) => op === 'equal').length, 1999);
});

test('diffCore keeps the coarse delete-all then insert-all script past MAX_DIFF_LINES', () => {
  const a = Array.from({ length: 5001 }, (_, index) => `old-${index}`);
  const b = ['new'];
  const ops = diffCore(a, b);
  assert.deepEqual(Array.from(ops), new Array(5001).fill('delete').concat('insert'));
  assertScriptReconstructs(a, b, ops, 'coarse line-cap diff');
});

test('diffCore caps the edit distance: a wholly rewritten 1,000-line core degrades at once', () => {
  const a = Array.from({ length: 1000 }, (_, index) => `old-${index}`);
  const b = Array.from({ length: 1000 }, (_, index) => `new-${index}`);
  const ops = diffCore(a, b);
  assert.equal(ops.coarse, true);
  assertScriptReconstructs(a, b, ops, 'distance-capped core');
  const near = a.slice();
  for (let i = 0; i < 1000; i += 4) near[i] = `edit-${i}`; // 250 changed lines stay exact
  assert.equal(diffCore(a, near).coarse, undefined);
});

test('diffCore keeps the empty-side fast paths', () => {
  assert.deepEqual(Array.from(diffCore([], ['a', 'b'])), ['insert', 'insert']);
  assert.deepEqual(Array.from(diffCore(['a', 'b'], [])), ['delete', 'delete']);
});

// ── Pure diff: diffLineRegions classification ──

test('identical text produces no regions', () => {
  assert.deepEqual(diffLineRegions('a\nb\nc\n', 'a\nb\nc\n'), []);
});

test('a new file (no HEAD content) marks every line added', () => {
  assert.deepEqual(diffLineRegions('', 'x\ny\n'), [
    { type: 'added', startLine: 1, endLine: 2 },
  ]);
});

test('a file missing from HEAD is one added block, whatever its newlines or blank lines', () => {
  const regions = (buffer) => untrackedBlocks(splitLines(buffer)).map((b) => [b.type, b.anchorLine, b.endLine]);
  assert.deepEqual(regions('line1\nline2'), [['added', 1, 2]], 'no trailing newline is still added, not modified');
  assert.deepEqual(regions('a\n\nb'), [['added', 1, 3]], 'an inner blank line does not split the block');
  assert.deepEqual(regions('x\ny\n'), [['added', 1, 2]], 'Monaco\'s trailing empty line is not marked');
  assert.deepEqual(regions('typing'), [['added', 1, 1]]);
  assert.equal(untrackedBlocks(["x"])[0].oldLines.length, 0);
});

test('a pure insertion in the middle is one added region at the new lines', () => {
  // a, b, c -> a, NEW1, NEW2, b, c
  assert.deepEqual(diffLineRegions('a\nb\nc\n', 'a\nNEW1\nNEW2\nb\nc\n'), [
    { type: 'added', startLine: 2, endLine: 3 },
  ]);
});

test('a single-line replacement is one modified region', () => {
  assert.deepEqual(diffLineRegions('a\nb\nc\n', 'a\nB\nc\n'), [
    { type: 'modified', startLine: 2, endLine: 2 },
  ]);
});

test('a pure deletion is one deleted boundary marker', () => {
  // a, b, c, d -> a, d  (b and c removed; boundary lands on the line now there)
  const regions = diffLineRegions('a\nb\nc\nd\n', 'a\nd\n');
  assert.equal(regions.length, 1);
  assert.equal(regions[0].type, 'deleted');
  assert.equal(regions[0].startLine, regions[0].endLine);
});

test('collapsing a multi-line file to a single line yields exactly one deleted marker', () => {
  // old has a trailing newline (3 "lines"), new is one line with none: the
  // deletion of "a" and of the trailing empty both clamp to line 1 -> dedupe.
  const regions = diffLineRegions('a\nb\n', 'b');
  assert.deepEqual(regions, [{ type: 'deleted', startLine: 1, endLine: 1 }]);
});

test('a deletion at end-of-file clamps the boundary to the last line', () => {
  const regions = diffLineRegions('a\nb\nc\n', 'a\n');
  assert.equal(regions.length, 1);
  assert.equal(regions[0].type, 'deleted');
  assert.ok(regions[0].startLine >= 1);
});

test('mixed edit (replace + append) yields modified then added (the smoke scenario)', () => {
  const head = 'line1\nline2\nline3\n';
  const buffer = 'line1\nCHANGED\nline3\nADDED\n';
  assert.deepEqual(diffLineRegions(head, buffer), [
    { type: 'modified', startLine: 2, endLine: 2 },
    { type: 'added', startLine: 4, endLine: 4 },
  ]);
});

test('replacing more lines than removed still classifies as modified across the new span', () => {
  // a, OLD, z -> a, N1, N2, z : 1 removed + 2 inserted => modified over both new lines
  assert.deepEqual(diffLineRegions('a\nOLD\nz\n', 'a\nN1\nN2\nz\n'), [
    { type: 'modified', startLine: 2, endLine: 3 },
  ]);
});

test('a changed core past the line cap degrades to one coarse modified region', () => {
  // No common prefix/suffix, both sides over MAX_DIFF_LINES -> the LCS is
  // skipped and the whole new span is reported as one modified region.
  const oldText = Array.from({ length: 6000 }, (_, i) => `old${i}`).join('\n');
  const newText = Array.from({ length: 6000 }, (_, i) => `new${i}`).join('\n');
  assert.deepEqual(diffLineRegions(oldText, newText), [
    { type: 'modified', startLine: 1, endLine: 6000 },
  ]);
});

test('an empty old side still diffs exactly (the stage patch over an empty index copy)', () => {
  const [block] = diffChangeBlocks([], ['a', '']);
  assert.deepEqual([block.type, block.newCount], ['added', 2], 'the trailing blank content line is kept');
});
