'use strict';

// The closed params schemas of running Jenny from a phone (row 277, Wave 3): projects and the folders they may use,
// schedules, the settings a phone may change, models, connections and saved permission rules. Joined in
// remote-contracts.js; who may send each one is declared in remote-authority.js.
const { ID, REVISION, ON, text, closed, all } = require('./remote-contract-parts');

const NAME = text(80);
// A folder of this PC as the folder list spelled it. No control character; the folder itself is checked on disk.
const FOLDER = Object.freeze({ type: 'string', minLength: 1, maxLength: 1024, pattern: '^[^\\u0000-\\u001f]+$' });
const PROJECT = Object.freeze({ type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' });
const RECORD = Object.freeze({ type: 'string', minLength: 1, maxLength: 128, pattern: '^[^\\u0000-\\u001f]+$' });
// `type` says which one of the other fields counts; primary-schedule-service.js reads it strictly.
const CADENCE = closed({
  type: { type: 'string', enum: ['once_at', 'daily_at', 'interval_minutes'] },
  once_at: { type: 'string', maxLength: 16 },
  daily_at: { type: 'string', maxLength: 5 },
  weekdays: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 6 }, maxItems: 7, uniqueItems: true },
  interval_minutes: { type: 'integer', minimum: 5, maximum: 10_080 },
}, ['type']);
const LABEL = text(200);
const WORDS = text(4000, 0);
const MODEL = Object.freeze({ type: 'string', minLength: 1, maxLength: 512, pattern: '^[^\\u0000-\\u001f]+$' });
const REPO = Object.freeze({ type: 'string', minLength: 3, maxLength: 300, pattern: '^[^\\u0000-\\u0020]+$' });
const VERSION = Object.freeze({ type: 'string', minLength: 1, maxLength: 96, pattern: '^[^\\u0000-\\u001f]+$' });
const SERVER = Object.freeze({ type: 'string', minLength: 1, maxLength: 64, pattern: '^[^\\u0000-\\u001f]+$' });
const DIGEST = Object.freeze({ type: 'string', pattern: '^[a-f0-9]{64}$' });
const NONE = closed({});

const RULE_KINDS = Object.freeze([
  'policy', 'rule', 'grant', 'file', 'file_exclusion', 'project_tool', 'jenny_rule', 'jenny_launch',
]);

const APP_OPERATION_SCHEMAS = Object.freeze({
  // No path: the drives and the home folder.
  'folders.list': closed({ path: FOLDER }),
  'projects.list': NONE,
  // A name alone makes a project without a folder; a folder brings its own name.
  'projects.create': closed({ name: NAME, path: FOLDER }, [], { minProperties: 1, maxProperties: 1 }),
  'projects.rename': all({ project_id: PROJECT, name: NAME }),
  'projects.set_folder': all({ project_id: PROJECT, path: FOLDER, expected_root_revision: REVISION }),
  'projects.delete': all({ project_id: PROJECT }),

  'schedules.list': NONE,
  'schedules.create': all({ kind: { type: 'string', enum: ['reminder', 'check'] }, label: LABEL, words: WORDS, cadence: CADENCE }),
  'schedules.update': closed({ id: RECORD, label: LABEL, words: WORDS, cadence: CADENCE, on: ON }, ['id'], { minProperties: 2 }),
  'schedules.delete': all({ id: RECORD }),
  'schedules.run_held': all({ id: RECORD }),
  'schedules.skip_held': all({ id: RECORD }),

  'settings.list': NONE,
  'settings.change': all({
    key: { type: 'string', pattern: '^[a-z][a-z0-9_]{0,63}$' },
    value: { anyOf: [{ type: 'boolean' }, { type: 'integer', minimum: -10_000, maximum: 10_000 }, { type: 'string', minLength: 1, maxLength: 64 }] },
  }),

  'models.status': NONE,
  'models.load': all({ model: MODEL }),
  'models.unload': NONE,
  'models.set_default': all({ model: MODEL }),
  'models.restart_engine': NONE,
  'models.download': all({ model: MODEL }),
  'models.download_cancel': all({ model: MODEL }),
  'models.hf_versions': all({ repo: REPO }),
  'models.hf_download': all({ repo: REPO, version_id: VERSION }),
  'models.hf_cancel': NONE,

  'connections.list': NONE,
  'connections.set_enabled': all({ name: SERVER, on: ON }),
  // `digest` names the exact command the phone showed; without it a connection that starts a program answers with it.
  'connections.test': closed({ name: SERVER, digest: DIGEST }, ['name']),
  'connections.approve': all({ name: SERVER, tools_digest: DIGEST }),
  'connections.add': closed({
    name: SERVER,
    transport: { type: 'string', enum: ['stdio', 'sse'] },
    command: { type: 'string', minLength: 1, maxLength: 1024, pattern: '^[^\\u0000-\\u001f]+$' },
    args: { type: 'array', items: { type: 'string', maxLength: 1024, pattern: '^[^\\u0000-\\u001f]*$' }, maxItems: 64 },
    url: { type: 'string', minLength: 1, maxLength: 2048, pattern: '^[^\\u0000-\\u0020]+$' },
    needs_key: ON,
  }, ['name', 'transport']),
  'connections.remove': all({ name: SERVER }),

  'rules.list': NONE,
  'rules.remove': closed({ kind: { type: 'string', enum: [...RULE_KINDS] }, id: RECORD, project_id: ID }, ['kind', 'id']),
});

module.exports = { APP_OPERATION_SCHEMAS };
