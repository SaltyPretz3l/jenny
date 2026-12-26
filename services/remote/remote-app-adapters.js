'use strict';

// Running Jenny from a phone (row 277, Waves 3 and 5): projects, schedules, settings, models, connections, saved rules,
// memory, Home with the calendar and usage, and the owner's boards, made together so the runtime names them once. `appServices` holds what the main process keeps outside the backend service:
//   protectedPaths()               folders of Jenny herself, never given to a project
//   applyFeatureSettingsPatch      the Settings page's own writer
//   getAppearanceRelay()           asks the PC's window for its appearance settings
//   offlineIntelligenceService     the default model
//   getCalendar()                  the calendar Home shows
//   getHfDownloads()               { lister, service } of the model downloads
const { createRemoteFolders } = require('./remote-folders');
const { createRemoteProjectsAdapter } = require('./remote-projects-adapter');
const { createRemoteSchedulesAdapter } = require('./remote-schedules-adapter');
const { createRemoteSettingsAdapter } = require('./remote-settings-adapter');
const { createRemoteModelsAdapter } = require('./remote-models-adapter');
const { createRemoteConnectionsAdapter } = require('./remote-connections-adapter');
const { createRemoteRulesAdapter } = require('./remote-rules-adapter');
const { createRemoteMemoryAdapter } = require('./remote-memory-adapter');
const { createRemoteHomeAdapter } = require('./remote-home-adapter');
const { createRemoteBoardsAdapter } = require('./remote-boards-adapter');

function createRemoteAppAdapters({ backendService, sessionAccess, assets, appServices } = {}) {
  const services = appServices || {};
  const models = createRemoteModelsAdapter({ backendService, appServices: services });
  const parts = [
    createRemoteProjectsAdapter({ backendService, folders: createRemoteFolders({ protectedPaths: services.protectedPaths }) }),
    createRemoteSchedulesAdapter({ backendService, sessionAccess }),
    createRemoteSettingsAdapter({ backendService, appServices: services }),
    models,
    createRemoteConnectionsAdapter({ backendService }),
    createRemoteRulesAdapter({ backendService, sessionAccess }),
    createRemoteMemoryAdapter({ backendService, sessionAccess }),
    createRemoteHomeAdapter({ backendService, sessionAccess, appServices: services }),
    createRemoteBoardsAdapter({ backendService, sessionAccess, assets }),
  ];
  return Object.freeze({ handlers: Object.freeze(Object.assign({}, ...parts.map((part) => part.handlers))), dispose: models.dispose });
}

module.exports = { createRemoteAppAdapters };
