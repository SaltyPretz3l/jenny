'use strict';

// Row 142: llamaServer.chooseRuntimeFolder / runtimeOptions / useRuntimeBuild,
// and S3's runtimeDownloadStart / Status / Cancel and runtimeFolderSummary.
// Row 262 E: loadTextOnce, which needs no build choice and so no auto_runtime_pick.
// A runtime folder is a place main will run programs from, so it enters only
// through this main dialog and the manager's folder-pick registry; the
// renderer then saves the list through engines.updateSettings, which keeps a
// new folder only if this dialog returned it. Build options name builds by an
// opaque per-session id; paths never cross IPC except the folder the user just
// picked (echoed for the list, as chooseLibraryFolder does). Results carry
// reason codes only, and so do the logs. The download channels take an
// architecture string at most: main (llama-server-runtime-download.js) owns the
// catalog, the URL and every path.

const fs = require('fs');
const path = require('path');

const { registerIpcInvokeHandlers } = require('../ipc-contract');
const { t } = require('../i18n-main');
const { buildFeatureFlags } = require('../feature-flags');
const { isLocalAbsolutePath, managedModelKey } = require('../shell-config-engines');
const { validateRuntimeExecutable } = require('./llama-server-runtime');

const REASON = /^[a-z][a-z0-9_]{0,79}$/;
const PROJECTOR_TYPE = /^[a-z0-9][a-z0-9_.-]{0,39}$/;
const ATTEMPT = /^[0-9a-f]{16}$/;

function registerLlamaServerRuntimeIpcHandlers(ipcMainLike, {
  getManager = () => null,
  shellConfigService = null,
  dialogImpl = null,
  getMainWindow = () => null,
  authorization = null,
  log = () => {},
  env = process.env,
  fsImpl = fs,
  platform = process.platform,
  validateImpl = validateRuntimeExecutable,
  // Row 142 S3 "Get a build" (services/llama-server-runtime-download.js).
  runtimeDownload = null,
} = {}) {
  const enabled = () => buildFeatureFlags(env, shellConfigService?.getState?.()?.featureOverrides || {})
    .auto_runtime_pick === true;
  const finish = (action, result) => {
    try {
      log(result.ok ? 'INFO' : 'WARN', `llama.server.ipc_${action}`, {
        ok: result.ok,
        ...(result.reason ? { reason: result.reason } : {}),
        ...(typeof result.picked === 'boolean' ? { picked: result.picked } : {}),
      });
    } catch (_error) { /* logging never breaks a result */ }
    return result;
  };
  const guarded = (action, call) => async (_event, payload) => {
    if (!enabled()) return finish(action, { ok: false, reason: 'flag_off' });
    try {
      return finish(action, await call(payload && typeof payload === 'object' ? payload : {}));
    } catch (error) {
      const reason = REASON.test(String(error?.reason || '')) ? error.reason : 'runtime_option_failed';
      return finish(action, { ok: false, reason });
    }
  };
  const managed = () => shellConfigService?.getLocalEngines?.()?.openaiCompatible?.managed || null;
  const entryFor = (modelTag) => {
    const key = managedModelKey(typeof modelTag === 'string' ? modelTag.slice(0, 512) : '');
    const perModel = managed()?.perModel;
    const entry = key && perModel && Object.prototype.hasOwnProperty.call(perModel, key) ? perModel[key] : null;
    return entry && entry.engine === 'llama-server' ? { key, entry } : null;
  };

  const chooseRuntimeFolder = guarded('choose_runtime_folder', async () => {
    const manager = getManager();
    if (!manager?.runtimeFolderPicks || !dialogImpl) return { ok: false, reason: 'manager_unavailable' };
    const picked = await dialogImpl.showOpenDialog(getMainWindow(), {
      title: t('main.dialog.llamaServer.selectRuntimeFolder', 'Select a folder of llama-server builds'),
      properties: ['openDirectory'],
    });
    if (picked.canceled) return { ok: true, picked: false, path: '' };
    const selected = String(picked.filePaths?.[0] || '');
    if (!isLocalAbsolutePath(selected, { platform })) return { ok: false, reason: 'network_path' };
    // A junction or symlink resolves somewhere the user did not pick.
    try {
      if (!fsImpl.lstatSync(selected).isDirectory()) return { ok: false, reason: 'link_folder' };
    } catch (_error) {
      return { ok: false, reason: 'folder_missing' };
    }
    manager.runtimeFolderPicks.record(selected);
    return { ok: true, picked: true, path: selected };
  });

  // Row 262: the same model and projector pair a launch of this model resolves.
  const optionsOf = (chooser, found) => {
    const modelPath = typeof found.entry.modelPath === 'string' ? found.entry.modelPath : '';
    const pair = getManager()?.resolveModelPair?.(String(found.entry.tag || found.key), modelPath) || { modelPath, projectorPath: '' };
    return chooser.optionsFor({
      modelPath: pair.modelPath || '',
      projectorPath: pair.projectorPath || '',
      savedRuntimePath: typeof found.entry.runtimePath === 'string' ? found.entry.runtimePath : '',
    });
  };

  // Row 205 D2: the build a model's failed load ran on, when the renderer asks from a failed load.
  // Main works the number out itself and checks its own record of the failure: the renderer's
  // word alone starts no download.
  const failedBuildFor = (payload, current) => {
    if (payload.afterFailedLoad !== true) return {};
    const lastError = String(getManager()?.getStatus?.().lastError || '');
    // Row 262: the catalog knows architectures, not projectors, so a projector failure earns no newer download.
    if (!/^llama_server_model_unsupported:/.test(lastError) || /:projector$/.test(lastError)) return {};
    return Number.isSafeInteger(current?.build) && current.build > 0 ? { afterFailedBuild: current.build } : {};
  };

  // Row 262 D: the manager's record of this model's last launch that its build could not read,
  // as bounded fields only (never a path, an argument or stderr), with the opaque attempt id
  // a bound "Use build N and retry" must name. Null for another model or no such failure.
  const failureFor = (found) => {
    const failure = getManager()?.getLastFailure?.();
    if (!failure || failure.modelKey !== found.key || !ATTEMPT.test(String(failure.attempt || ''))) return null;
    const part = /:(projector|chat_template)$/.exec(String(failure.reason || ''));
    const build = getManager()?.runtimeChooser?.buildOf?.(failure.binaryPath) || 0;
    return {
      attempt: failure.attempt,
      cause: part ? part[1] : 'format',
      source: /^llama_server_model_unsupported:bundled/.test(String(failure.reason || '')) ? 'bundled' : 'custom',
      ...(PROJECTOR_TYPE.test(String(failure.projectorType || '')) ? { projectorType: failure.projectorType } : {}),
      ...(Number.isSafeInteger(build) && build > 0 ? { build } : {}),
      ...(Number.isSafeInteger(failure.exitCode) ? { exitCode: failure.exitCode } : {}),
      ...(Number.isFinite(failure.at) ? { at: new Date(failure.at).toISOString() } : {}),
    };
  };
  const samePath = (left, right) => {
    const norm = (value) => (value ? path.resolve(String(value)) : '');
    return platform === 'win32' ? norm(left).toLowerCase() === norm(right).toLowerCase() : norm(left) === norm(right);
  };
  // A bound recovery acts only on the failure it was offered for: the same attempt (any later
  // launch or stop retires it), the same model and file pair, a confirmed cleanup, no env
  // override that would shadow the saved build, and a build still offered for this model.
  const boundRefusal = (chooser, found, payload) => {
    const manager = getManager();
    const failure = manager?.getLastFailure?.();
    if (!failure || failure.attempt !== payload.attempt || failure.modelKey !== found.key) return 'stale_failure';
    if (manager.binaryOverrideActive?.() === true) return 'env_override';
    if (manager.cleanupUnconfirmed?.() === true) return 'cleanup_pending';
    const pair = manager.resolveModelPair?.(String(found.entry.tag || found.key), typeof found.entry.modelPath === 'string' ? found.entry.modelPath : '');
    if (!pair || !samePath(pair.modelPath, failure.modelPath) || !samePath(pair.projectorPath, failure.projectorPath)) return 'stale_failure';
    return optionsOf(chooser, found).candidates.some((item) => item.id === payload.id) ? '' : 'stale_option';
  };

  const runtimeOptions = guarded('runtime_options', async (payload) => {
    const chooser = getManager()?.runtimeChooser;
    if (!chooser) return { ok: false, reason: 'manager_unavailable' };
    const found = entryFor(payload.modelTag);
    if (!found) return { ok: false, reason: 'unknown_model' };
    // A user asked what this model can run on: take a newer reviewed catalog first (row 205 S1b).
    await Promise.all([chooser.prepare({ retryFailed: true }), chooser.catalog?.refresh?.()]);
    const options = optionsOf(chooser, found);
    let download = null;
    if (runtimeDownload && options.architecture) {
      await runtimeDownload.warm?.();
      download = runtimeDownload.offerFor({ architecture: options.architecture, ...failedBuildFor(payload, options.current) });
    }
    const failure = payload.afterFailedLoad === true ? failureFor(found) : null;
    return {
      ok: true, architecture: options.architecture, current: options.current, candidates: options.candidates, download,
      ...(options.projectorType ? { projectorType: options.projectorType } : {}),
      ...(failure ? { failure } : {}),
      // An env override shadows any saved build, so switching here would change nothing.
      ...(payload.afterFailedLoad === true && getManager()?.binaryOverrideActive?.() === true ? { override: true } : {}),
    };
  });

  // The renderer names an architecture; main re-checks the offer and runs the job.
  const runtimeDownloadStart = guarded('runtime_download_start', async (payload) => {
    const chooser = getManager()?.runtimeChooser;
    if (!runtimeDownload || !chooser) return { ok: false, reason: 'manager_unavailable' };
    // No catalog refresh here: the build that downloads is the one the offer named.
    await chooser.prepare();
    const failed = payload.afterFailedLoad === true ? entryFor(payload.modelTag) : null;
    return runtimeDownload.start({
      architecture: typeof payload.architecture === 'string' ? payload.architecture.slice(0, 64) : '',
      ...(failed ? failedBuildFor(payload, optionsOf(chooser, failed).current) : {}),
    });
  });
  // Polled once a second while a download runs, so it writes no log line of its own.
  const runtimeDownloadStatus = async () => {
    if (!enabled()) return { ok: false, reason: 'flag_off' };
    return runtimeDownload ? { ok: true, ...runtimeDownload.status() } : { ok: false, reason: 'manager_unavailable' };
  };
  const runtimeDownloadCancel = guarded('runtime_download_cancel', async () => (
    runtimeDownload ? runtimeDownload.cancel() : { ok: false, reason: 'manager_unavailable' }
  ));
  const runtimeFolderSummary = guarded('runtime_folder_summary', async () => {
    const chooser = getManager()?.runtimeChooser;
    if (!chooser) return { ok: false, reason: 'manager_unavailable' };
    // No saved folder: nothing to count, so no probe of every trusted build.
    const roots = managed()?.runtimeRoots;
    if (!Array.isArray(roots) || roots.length === 0) return { ok: true, folders: [] };
    await chooser.prepare();
    return { ok: true, folders: chooser.rootSummary() };
  });

  // The click is the user's choice, so the build becomes the model's saved
  // build, written by main after the build validates again.
  const useRuntimeBuild = guarded('use_runtime_build', async (payload) => {
    const chooser = getManager()?.runtimeChooser;
    if (!chooser || !shellConfigService?.updateManagedLlamaServer) return { ok: false, reason: 'manager_unavailable' };
    const found = entryFor(payload.modelTag);
    if (!found) return { ok: false, reason: 'unknown_model' };
    // The id must still name a trusted build now (a removed folder or a build that
    // stopped validating retires it), not merely one that was offered earlier.
    // Row 262 D: a recovery names the failed attempt it was offered for; anything else is the
    // ordinary picker. A malformed attempt is refused rather than treated as the picker.
    const bound = Object.prototype.hasOwnProperty.call(payload, 'attempt');
    if (bound && !ATTEMPT.test(String(payload.attempt || ''))) return { ok: false, reason: 'stale_failure' };
    await chooser.prepare({ retryFailed: true });
    const before = bound ? boundRefusal(chooser, found, payload) : '';
    if (before) return { ok: false, reason: before };
    const binaryPath = chooser.pathForId(payload.id);
    if (!binaryPath || !chooser.isTrusted(binaryPath)) return { ok: false, reason: 'stale_option' };
    const checked = await validateImpl(binaryPath, { fsImpl, platform });
    if (!checked || checked.ok !== true || !checked.build) return { ok: false, reason: 'runtime_probe_failed' };
    // Re-read after the probe: a Tune save made meanwhile must not be overwritten.
    const fresh = entryFor(payload.modelTag);
    if (!fresh) return { ok: false, reason: 'unknown_model' };
    // And the failure again: a switch, a stop or another load during the probe retires it.
    const after = bound ? boundRefusal(chooser, fresh, payload) : '';
    if (after) return { ok: false, reason: after };
    // "Use bundled" clears the saved build (Tune's Use bundled does the same), so the
    // install path is never saved and the automatic choice still applies later.
    const bundled = chooser.isBundled(binaryPath);
    const { runtimePath: _oldPath, runtimeBuild: _oldBuild, ...rest } = fresh.entry;
    shellConfigService.updateManagedLlamaServer({
      perModel: { [fresh.key]: bundled ? rest : { ...rest, runtimePath: binaryPath, runtimeBuild: checked.build } },
    });
    const saved = entryFor(payload.modelTag)?.entry;
    if ((saved?.runtimePath || '') !== (bundled ? '' : binaryPath)) return { ok: false, reason: 'not_saved' };
    return { ok: true, build: checked.build, ...(bundled ? { bundled: true } : {}) };
  });

  // Row 262 E: "Load text only once" after a launch whose build could not read the model's
  // projector. Main checks its own record of that failure (this model, this file pair, a
  // confirmed cleanup) and arms the next launch of the model; the renderer then loads it.
  const armTextOnce = (payload) => {
    const manager = getManager();
    if (typeof manager?.armTextOnce !== 'function') return { ok: false, reason: 'manager_unavailable' };
    const found = entryFor(payload.modelTag);
    if (!found) return { ok: false, reason: 'unknown_model' };
    const failure = manager.getLastFailure?.();
    const tag = String(found.entry.tag || found.key);
    const pair = manager.resolveModelPair?.(tag, typeof found.entry.modelPath === 'string' ? found.entry.modelPath : '');
    if (!failure || failure.modelKey !== found.key || !/:projector$/.test(String(failure.reason || ''))
      || !pair || !samePath(pair.modelPath, failure.modelPath) || !samePath(pair.projectorPath, failure.projectorPath)) {
      return { ok: false, reason: 'stale_failure' };
    }
    if (failure.chatTemplate === 'rejects') return { ok: false, reason: 'chat_template_rejects' };
    if (manager.cleanupUnconfirmed?.() === true) return { ok: false, reason: 'cleanup_pending' };
    return manager.armTextOnce(tag) ? { ok: true } : { ok: false, reason: 'unknown_model' };
  };
  const loadTextOnce = async (_event, rawPayload) => {
    let result;
    try {
      result = armTextOnce(rawPayload && typeof rawPayload === 'object' ? rawPayload : {});
    } catch (_error) { // JB-317: a throwing store or file check answers a reason, as every sibling channel does.
      result = { ok: false, reason: 'load_text_once_failed' };
    }
    return finish('load_text_once', result);
  };

  return registerIpcInvokeHandlers(ipcMainLike, {
    'llamaServer.loadTextOnce': loadTextOnce,
    'llamaServer.chooseRuntimeFolder': chooseRuntimeFolder,
    'llamaServer.runtimeOptions': runtimeOptions,
    'llamaServer.useRuntimeBuild': useRuntimeBuild,
    'llamaServer.runtimeDownloadStart': runtimeDownloadStart,
    'llamaServer.runtimeDownloadStatus': runtimeDownloadStatus,
    'llamaServer.runtimeDownloadCancel': runtimeDownloadCancel,
    'llamaServer.runtimeFolderSummary': runtimeFolderSummary,
  // These hand main a place to run programs from, or choose one: a missing
  // authorizer trusts no sender (as llamaServer.chooseRuntime).
  }, typeof authorization?.authorize === 'function' ? authorization : { authorize: () => false });
}

module.exports = {
  registerLlamaServerRuntimeIpcHandlers,
};
