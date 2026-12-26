'use strict';

const SCOREBOARD_JS = [
  "'use strict';",
  '',
  '// Game night scoreboard for Sam, Maya, Jo, and Lee.',
  'class Scoreboard {',
  "  constructor(players = ['Sam', 'Maya', 'Jo', 'Lee']) {",
  '    this.scores = Object.fromEntries(players.map((name) => [name, 0]));',
  '  }',
  '',
  '  addPoint(player, delta = 1) {',
  '    if (!(player in this.scores)) {',
  '      throw new RangeError(`Unknown player: ${player}`);',
  '    }',
  '    this.scores[player] += delta;',
  '    return this.scores[player];',
  '  }',
  '',
  '  leader() {',
  '    return Object.entries(this.scores).sort((a, b) => b[1] - a[1])[0][0];',
  '  }',
  '}',
  '',
  'module.exports = { Scoreboard };',
  '',
].join('\n');

const SCOREBOARD_CSS = [
  '.score-card { display: grid; gap: 12px; padding: 18px; border-radius: 14px; }',
  '.score-name { font-size: 1.25rem; font-weight: 600; }',
  '.score-value { font-size: 2rem; font-variant-numeric: tabular-nums; }',
  '',
].join('\n');

const OLD_SCOREBOARD_BLOCK = [
  "  constructor(players = ['Sam', 'Maya', 'Jo', 'Lee']) {",
  '    this.scores = Object.fromEntries(players.map((name) => [name, 0]));',
  '  }',
  '',
  '  addPoint(player, delta = 1) {',
  '    if (!(player in this.scores)) {',
  '      throw new RangeError(`Unknown player: ${player}`);',
  '    }',
  '    this.scores[player] += delta;',
  '    return this.scores[player];',
  '  }',
].join('\n');

const NEW_SCOREBOARD_BLOCK = [
  "  constructor(players = ['Sam', 'Maya', 'Jo', 'Lee']) {",
  '    this.scores = Object.fromEntries(players.map((name) => [name, 0]));',
  '    this.history = [];',
  '  }',
  '',
  '  addPoint(player, delta = 1) {',
  '    if (!(player in this.scores)) {',
  '      throw new RangeError(`Unknown player: ${player}`);',
  '    }',
  '    this.scores[player] += delta;',
  '    this.history.push({ player, delta });',
  '    return this.scores[player];',
  '  }',
  '',
  '  undoLast() {',
  '    const last = this.history.pop();',
  '    if (!last) return null;',
  '    this.scores[last.player] -= last.delta;',
  '    return last;',
  '  }',
].join('\n');

const FINAL_REPLY_WITH_SKETCH = [
  '`undoLast()` now takes back the last score change. The button still needs wiring up.',
  '',
  '```sketch',
  'title How undo works',
  'tap Add a point',
  'board Scoreboard',
  'hist Score changes (cylinder)',
  'undo Undo',
  'tap -> board addPoint()',
  'board -> hist push(player, delta)',
  'undo -> hist pop()',
  'hist -> board revert score',
  '```',
].join('\n');

const MAYA_ASK = '@Jenny can you add undo to scoreboard.js and sketch how it works?';
const JO_ASK = '@Jenny what happens if we hit undo twice?';
// Matches NEW_SCOREBOARD_BLOCK: two pops revert two changes; an empty history returns null.
const JO_REPLY = 'It’ll undo the last two score changes. If there’s nothing left to undo, it stops.';

module.exports = {
  MAYA_ASK,
  JO_ASK,
  JO_REPLY,
  SCOREBOARD_JS,
  SCOREBOARD_CSS,
  OLD_SCOREBOARD_BLOCK,
  NEW_SCOREBOARD_BLOCK,
  FINAL_REPLY_WITH_SKETCH,
};
