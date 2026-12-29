'use strict';

// Settings > Tools > Offline Wikipedia (row 288). Every handler sits behind the
// trusted-sender authorizer; payloads are closed, and chooseFile opens a
// main-owned OS dialog and validates the picked .zim before saving.

const { registerIpcInvokeHandlers } = require('../ipc-contract');
const { t } = require('../i18n-main');
const { inspectZimFile } = require('../kiwix-zim-file');

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function hasExactKeys(value, expected) {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  return keys.length === expected.length && expected.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function reasonError(reason) {
  return Object.assign(new Error(reason), { reason });
}

function registerOfflineWikipediaIpc(ipcMain, {
  backendService,
  authorization,
  dialogImpl = null,
  getMainWindow = () => null,
  inspectFile = inspectZimFile,
}) {
  const getService = () => backendService?.offlineWikipedia || null;
  const getDialog = () => dialogImpl || require('electron').dialog;

  const safe = async (operation) => {
    const service = getService();
    try {
      return await operation(service);
    } catch (error) {
      const reason = /^[a-z0-9_]{1,100}$/u.test(error?.reason || '') ? error.reason : 'offline_wikipedia_operation_failed';
      return {
        ...(service?.getState?.() || {}),
        ok: false,
        available: Boolean(service),
        reason,
      };
    }
  };

  const requireService = (service) => {
    if (!service) throw reasonError('offline_wikipedia_unavailable');
    return service;
  };

  const noPayload = (handler) => (_event, payload) => safe(async (service) => {
    if (payload !== undefined) throw reasonError('unexpected_payload');
    return handler(service);
  });

  return registerIpcInvokeHandlers(ipcMain, {
    'offlineWikipedia.getState': noPayload(async (service) => {
      if (!service) return { ok: true, available: false };
      return { ok: true, available: true, ...service.getState() };
    }),
    'offlineWikipedia.setEnabled': (_event, payload) => safe(async (service) => {
      const active = requireService(service);
      if (!hasExactKeys(payload, ['enabled']) || typeof payload.enabled !== 'boolean') {
        throw reasonError('invalid_payload');
      }
      backendService.configService.updateWikipediaSettings({ enabled: payload.enabled });
      await active.sync();
      return { ok: true, available: true, ...active.getState() };
    }),
    'offlineWikipedia.chooseFile': noPayload(async (service) => {
      const active = requireService(service);
      const win = getMainWindow?.() || undefined;
      const result = await getDialog().showOpenDialog(win, {
        title: t('main.wikipedia.chooseZimTitle', 'Choose Wikipedia ZIM file'),
        properties: ['openFile'],
        filters: [{ name: 'Kiwix ZIM', extensions: ['zim'] }],
      });
      const picked = !result?.canceled && Array.isArray(result?.filePaths) ? String(result.filePaths[0] || '').trim() : '';
      if (!picked) {
        return { ok: true, available: true, cancelled: true, ...active.getState() };
      }
      const checked = await inspectFile(picked);
      if (!checked.ok) {
        return { ok: false, available: true, reason: `file_${checked.reason}`, ...active.getState() };
      }
      backendService.configService.updateWikipediaSettings({ zimPath: checked.path });
      await active.sync();
      return { ok: true, available: true, ...active.getState() };
    }),
    'offlineWikipedia.retry': noPayload(async (service) => {
      const active = requireService(service);
      await active.retry();
      return { ok: true, available: true, ...active.getState() };
    }),
    'offlineWikipedia.install': (_event, payload) => safe(async (service) => {
      const active = requireService(service);
      if (!hasExactKeys(payload, ['confirmed']) || payload.confirmed !== true) {
        throw reasonError('opt_in_required');
      }
      const result = typeof active.startInstall === 'function'
        ? active.startInstall({ confirmed: true })
        : await active.install({ confirmed: true });
      return {
        ok: result?.ok === true,
        available: true,
        reason: result?.ok === true ? '' : String(result?.code || 'install_failed'),
        ...active.getState(),
      };
    }),
    'offlineWikipedia.cancel': noPayload(async (service) => {
      const active = requireService(service);
      active.installer.cancel();
      return { ok: true, available: true, ...active.getState() };
    }),
  }, authorization);
}

module.exports = { registerOfflineWikipediaIpc };
