'use strict';

/* Rewrites the saved timeline reference, or compares it with what today's code does.
 *
 *   node scripts/dev/record-timeline-reference.js [--check] [--only <scenario id>]
 *
 * `--check` writes nothing and exits 1 at the first scenario that differs, naming the row and field.
 * A new difference between the references also belongs in differences.json (see the README beside it). */

const fs = require('node:fs');

const { firstTraceDifference } = require('../../tests/helpers/timeline-reference-compare');
const { TRACE_DIR, readTrace, tracePath } = require('../../tests/helpers/timeline-reference-files');
const { recordById, recordingIds, serializeTrace } = require('../../tests/helpers/timeline-reference-traces');

function parseArguments(argv) {
  const options = { check: false, only: '' };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--check') options.check = true;
    else if (argv[index] === '--only' && argv[index + 1]) options.only = argv[index += 1];
    else throw new Error(`Unknown argument "${argv[index]}". Use [--check] [--only <scenario id>].`);
  }
  if (options.only && !recordingIds().includes(options.only)) {
    throw new Error(`No scenario is called "${options.only}". The ids are: ${recordingIds().join(', ')}.`);
  }
  return options;
}

async function main() {
  const { check, only } = parseArguments(process.argv.slice(2));
  const ids = only ? [only] : recordingIds();
  if (!check) fs.mkdirSync(TRACE_DIR, { recursive: true });
  for (const id of ids) {
    const recorded = serializeTrace(await recordById(id));
    const saved = readTrace(id);
    if (!check) {
      fs.writeFileSync(tracePath(id), recorded);
      console.log(`${saved === recorded ? 'unchanged' : 'written'} ${id}`);
    } else if (saved !== recorded) {
      const where = saved ? firstTraceDifference(JSON.parse(saved), JSON.parse(recorded)) : 'no saved trace';
      console.error(`${id} differs: ${where || 'only the file format'}`);
      return 1;
    }
  }
  if (check) console.log(`${ids.length} recordings match their saved traces.`);
  return 0;
}

main().then((code) => { process.exitCode = code; }, (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
