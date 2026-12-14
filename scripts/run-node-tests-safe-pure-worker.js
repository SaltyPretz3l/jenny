'use strict';

// Single-process worker for opt-in --batch-pure runs (row 235 W4.6).
// Loads a verified batch of stateless pure-JS CommonJS unit tests into one
// `node --test` process so per-file V8/Node startup cost is amortized.
const path = require('path');

const files = JSON.parse(process.env.JENNY_PURE_BATCH_FILES || '[]');
for (const file of files) {
  require(path.resolve(file));
}
