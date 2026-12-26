'use strict';

// The closed params schemas of memory, usage, Home, the calendar and personal boards (row 277, Wave 5, G24). Joined in
// remote-contracts.js; who may send each one is declared in remote-authority.js.
const { ID, ASSET_ID, ON, REVISION, text, closed, all } = require('./remote-contract-parts');

const PROJECT = Object.freeze({ type: 'string', pattern: '^project_[A-Za-z0-9_-]{1,128}$' });
const MEMORY = Object.freeze({ type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const FINGERPRINT = Object.freeze({ type: 'string', pattern: '^sha256:[0-9a-f]{64}$' });
const CHANGE = Object.freeze({ type: 'string', pattern: '^[A-Za-z0-9_.:-]{1,128}$' });
// The PC's own clock, never converted: the phone may be in another zone.
const WHEN = Object.freeze({ type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}$' });
const DAY = Object.freeze({ type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' });
const EVENT = Object.freeze({
  title: text(200), start: WHEN, end: WHEN, all_day: ON, notes: text(2000, 0),
  repeats: { type: 'string', enum: ['none', 'daily', 'weekdays', 'weekly', 'biweekly', 'monthly', 'yearly'] },
  category: { type: 'string', pattern: '^[a-z][a-z0-9_-]{0,39}$' },
});
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const BOARD = Object.freeze({ type: 'string', pattern: `^board_${UUID}$` });
const CARD = Object.freeze({ type: 'string', pattern: `^${UUID}$` });
const PICTURE = Object.freeze({ type: 'string', pattern: '^[0-9a-f]{64}$' });
const BOARD_NAME = Object.freeze({ type: 'string', minLength: 1, maxLength: 200, pattern: '^[^\\u0000-\\u001f\\u007f-\\u009f]+$' });
const NOTE = text(4000);
const PLACE = Object.freeze({ type: 'number', minimum: -1e6, maximum: 1e6 });
const PROPOSAL = Object.freeze({ type: 'string', minLength: 1, maxLength: 500, pattern: '^[^\\u0000-\\u001f]+$' });
const CHANGE_NUMBER = Object.freeze({ type: 'integer', minimum: 1, maximum: 100_000 });

// One change of one board, in the phone's words; remote-board-parts.js turns it into the board model's operation.
// `where` names the board: its id, and on a team its team and project too.
function boardChange(where) {
  const named = Object.keys(where);
  const change = (action, fields) => closed({ ...where, action: { const: action }, ...fields }, [...named, 'action', ...Object.keys(fields)]);
  return {
    oneOf: [
      change('add_note', { text: NOTE }),
      change('edit_note', { card_id: CARD, content_rev: REVISION, text: NOTE }),
      change('move', { card_id: CARD, geo_rev: REVISION, x: PLACE, y: PLACE }),
      change('remove', { card_id: CARD, content_rev: REVISION }),
    ],
  };
}

// Without `n`: every addition Jenny proposed when accepting, everything still waiting when declining.
const boardDecide = (where) => closed(
  { ...where, proposal_id: PROPOSAL, accept: ON, n: CHANGE_NUMBER },
  [...Object.keys(where), 'proposal_id', 'accept'],
);

const HOME_OPERATION_SCHEMAS = Object.freeze({
  'memory.list': closed({}),
  'memory.update': closed({ memory_id: MEMORY, project_id: PROJECT, revision: MEMORY, text: text(400), always_on: ON },
    ['memory_id', 'project_id', 'revision']),
  'memory.forget': all({ memory_id: MEMORY, project_id: PROJECT, revision: MEMORY }),
  'memory.undo': all({ change_id: CHANGE, project_id: PROJECT }),
  'memory.decide': all({ session_id: ID, fingerprint: FINGERPRINT, project_id: PROJECT, keep: ON }),

  'usage.stats': closed({}),

  'home.get': closed({}),
  'home.loop_add': closed({ label: text(200), details: text(4000, 0) }, ['label']),
  'home.loop_edit': closed({ loop_id: ID, label: text(200), details: text(4000, 0) }, ['loop_id']),
  'home.loop_move': all({ loop_id: ID, to: { type: 'string', enum: ['later_today', 'tomorrow', 'next_week', 'open', 'done'] } }),
  'home.loop_delete': all({ loop_id: ID }),
  // `was` is the text the phone showed, so a note typed on the PC meanwhile is not written over.
  'home.note_save': all({ note_id: ID, was: text(4000, 0), text: text(4000, 0) }),

  'calendar.list': all({ start: DAY, end: DAY }),
  'calendar.create': closed({ ...EVENT }, ['title', 'start']),
  // `only` is the start of the one time of a repeating event that changes, `seen_at` the `changed_at` it was read with.
  'calendar.update': closed({ event_id: ID, seen_at: text(40, 0), ...EVENT, only: WHEN }, ['event_id', 'seen_at', 'title', 'start']),
  'calendar.delete': all({ event_id: ID }),

  'boards.list': all({ project_id: PROJECT }),
  'boards.get': all({ board_id: BOARD }),
  'boards.create': all({ project_id: PROJECT, name: BOARD_NAME }),
  'boards.rename': all({ board_id: BOARD, name: BOARD_NAME }),
  'boards.delete': all({ board_id: BOARD }),
  'boards.restore': all({ board_id: BOARD }),
  'boards.change': boardChange({ board_id: BOARD }),
  'boards.undo': all({ board_id: BOARD }),
  'boards.decide': boardDecide({ board_id: BOARD }),
  'boards.picture': all({ board_id: BOARD, picture: PICTURE }),
});

const HOME_BYTE_BOUNDS = Object.freeze({
  'home.loop_add': [['details', 16 * 1024]],
  'home.loop_edit': [['details', 16 * 1024]],
  'home.note_save': [['was', 16 * 1024], ['text', 16 * 1024]],
});

module.exports = { HOME_OPERATION_SCHEMAS, HOME_BYTE_BOUNDS, BOARD, BOARD_NAME, PICTURE, DAY, ASSET_ID, boardChange, boardDecide };
