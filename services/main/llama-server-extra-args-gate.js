'use strict';

// Row 205 S5b: what decides that a model's "Extra arguments" are saved.
// Typed text reaches a process command line, so the renderer never writes it on
// its own word. llamaServer.extraArgs checks the text and, asked to confirm,
// shows the exact arguments in a main dialog; an accepted list is recorded here
// for this session. engines.updateSettings then keeps a changed list only when
// it equals the recorded one (reconcileExtraArgs, called by the managed write in
// llama-server-runtime.js). Clearing the arguments needs no dialog. Results and
// logs carry reason codes; the arguments themselves are never logged.

const { registerIpcInvokeHandlers } = require('../ipc-contract');
const { t } = require('../i18n-main');
const { buildFeatureFlags } = require('../feature-flags');
const { managedModelKey } = require('../shell-config-engines');
const { ownsPlacement } = require('../backend/llama-server-memory-fit');
const {
  checkExtraArgs, extraArgsOwnDrafting, formatExtraArgs, parseExtraArgsText, sameExtraArgs,
} = require('../llama-server-extra-args');

const MAX_CONFIRMED = 64;
const CONFIRMED_FOR_MS = 5 * 60 * 1000;

// model key -> the list the user accepted in the dialog, until it is saved. An
// acceptance the drawer never saved (closed, discarded, a failed write) lapses
// after a few minutes instead of standing for the rest of the session.
function createExtraArgsConfirmations({ now = Date.now, ttlMs = CONFIRMED_FOR_MS } = {}) {
  const confirmed = new Map();
  return {
    record(key, args) {
      confirmed.delete(key);
      confirmed.set(key, { args: [...args], until: now() + ttlMs });
      if (confirmed.size > MAX_CONFIRMED) confirmed.delete(confirmed.keys().next().value);
    },
    has(key, args) {
      const entry = confirmed.get(key);
      if (entry && entry.until < now()) confirmed.delete(key);
      return confirmed.has(key) && sameExtraArgs(entry.args, args);
    },
    consume: (key) => confirmed.delete(key),
  };
}

function savedArgsOf(entry) {
  return Array.isArray(entry?.extraArgs) ? entry.extraArgs : [];
}

// One entry of a managed patch against the saved entry:
//   absent, or equal to saved -> the saved list stays
//   an empty list             -> cleared
//   confirmed this session    -> accepted
//   anything else             -> the saved list stays, and the key is reported
function reconcileExtraArgs(raw, saved, key, confirmations) {
  const kept = savedArgsOf(saved);
  const asked = raw && Object.prototype.hasOwnProperty.call(raw, 'extraArgs') ? raw.extraArgs : undefined;
  if (asked === undefined || (Array.isArray(asked) && sameExtraArgs(asked, kept))) {
    return { args: kept, accepted: false, rejected: false };
  }
  if (Array.isArray(asked) && asked.length === 0) {
    return { args: [], accepted: false, rejected: false };
  }
  if (confirmations?.has?.(key, asked) === true && checkExtraArgs(asked).ok) {
    return { args: [...asked], accepted: true, rejected: false };
  }
  return { args: kept, accepted: false, rejected: true };
}

function registerLlamaServerExtraArgsIpc(ipcMainLike, {
  shellConfigService = null,
  confirmations = null,
  dialogImpl = null,
  getMainWindow = () => null,
  authorization = null,
  log = () => {},
  env = process.env,
} = {}) {
  // The same flag that gates every managed llama-server write.
  const enabled = () => buildFeatureFlags(env, shellConfigService?.getState?.()?.featureOverrides || {})
    .llama_server_acceleration === true;
  const finish = (result, confirm) => {
    try {
      log(result.ok ? 'INFO' : 'WARN', 'llama.server.ipc_extra_args', {
        ok: result.ok, confirm, ...(result.reason ? { reason: result.reason } : {}),
        ...(typeof result.confirmed === 'boolean' ? { confirmed: result.confirmed } : {}),
      });
    } catch (_error) { /* logging never breaks a result */ }
    return result;
  };

  const extraArgs = async (_event, rawPayload) => {
    const payload = rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
    const confirm = payload.confirm === true;
    if (!enabled()) return finish({ ok: false, reason: 'flag_off' }, confirm);
    const key = managedModelKey(typeof payload.modelTag === 'string' ? payload.modelTag.slice(0, 512) : '');
    if (!key) return finish({ ok: false, reason: 'unknown_model' }, confirm);
    const parsed = parseExtraArgsText(payload.text);
    if (!parsed.ok) {
      return finish({ ok: false, reason: parsed.reason, ...(parsed.flag ? { flag: parsed.flag } : {}) }, confirm);
    }
    const answer = {
      ok: true,
      args: parsed.args,
      ownsPlacement: ownsPlacement(parsed.args),
      ownsDrafting: extraArgsOwnDrafting(parsed.args),
    };
    // Typing only checks: one quiet answer per keystroke pause, no log line.
    if (!confirm) return { ...answer, confirmed: false };
    const perModel = shellConfigService?.getLocalEngines?.()?.openaiCompatible?.managed?.perModel;
    const saved = perModel && Object.prototype.hasOwnProperty.call(perModel, key) ? perModel[key] : null;
    if (parsed.args.length === 0 || sameExtraArgs(parsed.args, savedArgsOf(saved))) {
      return finish({ ...answer, confirmed: true }, confirm);
    }
    if (!confirmations || !dialogImpl?.showMessageBox) return finish({ ok: false, reason: 'manager_unavailable' }, confirm);
    const model = typeof saved?.tag === 'string' && saved.tag ? saved.tag : key;
    const choice = await dialogImpl.showMessageBox(getMainWindow(), {
      type: 'question',
      buttons: [
        t('main.dialog.llamaServer.extraArgsUse', 'Use these arguments'),
        t('main.dialog.llamaServer.extraArgsCancel', 'Cancel'),
      ],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
      message: t('main.dialog.llamaServer.extraArgsQuestion', 'Start {model} with these extra arguments?', { model }),
      detail: `${formatExtraArgs(parsed.args)}\n\n${t(
        'main.dialog.llamaServer.extraArgsDetail',
        'They are passed to llama-server each time this model starts.'
      )}`,
    });
    if (choice?.response !== 0) return finish({ ...answer, confirmed: false }, confirm);
    confirmations.record(key, parsed.args);
    return finish({ ...answer, confirmed: true }, confirm);
  };

  return registerIpcInvokeHandlers(ipcMainLike, {
    'llamaServer.extraArgs': extraArgs,
  // What it confirms reaches a command line: a missing authorizer trusts no sender.
  }, typeof authorization?.authorize === 'function' ? authorization : { authorize: () => false });
}

module.exports = {
  createExtraArgsConfirmations,
  reconcileExtraArgs,
  registerLlamaServerExtraArgsIpc,
};
