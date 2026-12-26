'use strict';

// Closed schemas for the desktop's own remote.* IPC (row 229 R1.4): what the
// Settings page may ask main to do. The renderer paints untrusted model output,
// so main checks every payload here before it acts. Wire keys are snake_case
// like the rest of the bridge; the settings patch is mapped to the shell
// config's own key names in one place.
const Ajv = require('ajv');
const { REMOTE_LIMITS } = require('./remote-limits');
const { remoteError } = require('./remote-errors');
const { KEEP_AWAKE_MODES } = require('../shell-config-remote-control');

const EMPTY = Object.freeze({ type: 'object', additionalProperties: false, properties: {} });
const DEVICE_ID = Object.freeze({ type: 'string', pattern: '^rdev_[A-Za-z0-9]{16,32}$' });
const ORIGIN = Object.freeze({ type: 'string', minLength: 8, maxLength: 300 });

const IPC_SCHEMAS = Object.freeze({
  // `detail` is what the Settings page sends; the health pill's plain look
  // never loads this module while the feature is off.
  getState: Object.freeze({ type: 'object', additionalProperties: false, properties: { detail: { type: 'boolean' } } }),
  updateSettings: Object.freeze({
    type: 'object',
    additionalProperties: false,
    minProperties: 1,
    properties: {
      enabled: { type: 'boolean' },
      port: { type: 'integer', minimum: REMOTE_LIMITS.MIN_PORT, maximum: REMOTE_LIMITS.MAX_PORT },
      allow_lan: { type: 'boolean' },
      lan_interface: { type: ['string', 'null'], maxLength: 15 },
      custom_https_origin: { type: 'string', maxLength: 300 },
      keep_in_tray: { type: 'boolean' },
      push_enabled: { type: 'boolean' },
      webhook_enabled: { type: 'boolean' },
      files_enabled: { type: 'boolean' },
      keep_awake: { enum: [...KEEP_AWAKE_MODES] },
      webhook_url: { type: 'string', maxLength: REMOTE_LIMITS.WEBHOOK_URL_MAX },
    },
  }),
  setWebhookToken: Object.freeze({
    type: 'object',
    additionalProperties: false,
    required: ['token'],
    properties: { token: { type: ['string', 'null'], maxLength: 256 } },
  }),
  openPairing: Object.freeze({
    type: 'object',
    additionalProperties: false,
    required: ['origin'],
    properties: { origin: ORIGIN, for_device_id: DEVICE_ID },
  }),
  closePairing: EMPTY,
  revokeDevice: Object.freeze({
    type: 'object', additionalProperties: false, required: ['device_id'], properties: { device_id: DEVICE_ID },
  }),
  renameDevice: Object.freeze({
    type: 'object',
    additionalProperties: false,
    required: ['device_id', 'label'],
    properties: { device_id: DEVICE_ID, label: { type: 'string', minLength: 1, maxLength: REMOTE_LIMITS.DEVICE_LABEL_MAX } },
  }),
  // Full control for one phone (row 277): open its set-up, confirm the code both screens show, give up, or take it
  // away. `end_terminal` ends only the terminal that phone has open; `end_pc_tools` stops the browser
  // and Computer Use in the chats it used them in.
  setFullControl: Object.freeze({
    type: 'object',
    additionalProperties: false,
    required: ['device_id', 'step'],
    properties: { device_id: DEVICE_ID, step: { enum: ['open', 'confirm', 'cancel', 'remove', 'end_terminal', 'end_pc_tools'] }, code: { type: 'string', pattern: '^[A-Z2-9]{6}$' } },
  }),
  forgetAll: EMPTY,
  probeTailscale: EMPTY,
  listLanInterfaces: EMPTY,
  sendTestAlert: EMPTY,
});

const SETTINGS_KEYS = Object.freeze({
  enabled: 'enabled',
  port: 'port',
  allow_lan: 'allowLan',
  lan_interface: 'lanInterface',
  custom_https_origin: 'customHttpsOrigin',
  keep_in_tray: 'keepInTray',
  push_enabled: 'pushEnabled',
  webhook_enabled: 'webhookEnabled',
  files_enabled: 'filesEnabled',
  keep_awake: 'keepAwake',
});
// `webhook_url` is accepted by the updateSettings schema but is not a stored setting: the service puts it in the
// secure store (JB-238), so it is in neither the config patch nor the settings view.

const ajv = new Ajv({ allErrors: false, strict: true, allowUnionTypes: true });
const validators = new Map();

function isIpcMethod(method) {
  return Object.prototype.hasOwnProperty.call(IPC_SCHEMAS, method);
}

// Returns the checked payload (a missing payload is an empty object) or throws
// invalid_request.
function validateIpcPayload(method, payload) {
  if (!isIpcMethod(method)) throw remoteError('invalid_request', 'method');
  let validate = validators.get(method);
  if (!validate) {
    validate = ajv.compile(IPC_SCHEMAS[method]);
    validators.set(method, validate);
  }
  const value = payload === undefined || payload === null ? {} : payload;
  if (!validate(value)) throw remoteError('invalid_request', 'payload');
  return value;
}

// The wire patch in the shell config's key names.
function settingsPatch(payload) {
  const patch = {};
  for (const [wire, key] of Object.entries(SETTINGS_KEYS)) {
    if (Object.prototype.hasOwnProperty.call(payload, wire)) patch[key] = payload[wire];
  }
  return patch;
}

// The stored block in wire names; nothing secret lives in it (the webhook address is kept out).
function settingsView(config) {
  const view = {};
  for (const [wire, key] of Object.entries(SETTINGS_KEYS)) view[wire] = config[key];
  return view;
}

module.exports = { IPC_SCHEMAS, isIpcMethod, validateIpcPayload, settingsPatch, settingsView };
