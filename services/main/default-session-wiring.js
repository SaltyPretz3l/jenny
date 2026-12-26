'use strict';

const { installDefaultSessionPermissionGuard } = require('./default-session-permission-guard');
const { createDisplayMediaSourceHandler } = require('./display-media-source-handler');
const { isMainFrameCaptureRequest } = require('./display-capture-slot');
const { createArtifactFrameProtocol } = require('../artifact-frame-protocol');
const { createSketchFrameProtocol } = require('../sketch-frame-protocol');
const { buildFeatureFlags } = require('../feature-flags');
const { isRemoteFileUrl } = require('../remote-file-url');

// Chromium on Windows serves file://host/... (and file:////host/...) over SMB,
// handing the user's NTLM hash to whatever host model-authored content names.
// The pattern's host part is ignored for file: URLs, so this matches every
// file: request of every resource type (a remote script or stylesheet leaks the
// hash like any other); app pages and local files (host-less file:///) still
// pass. The list names every resource type Electron's filter accepts, script
// and stylesheet included (JB-250); an unknown token such as 'other' (a
// details.resourceType, not a filter type) throws "Invalid type" and aborts
// backend start. The web patterns are for frames only (JB-423): the listener
// passes every other web request as before.
const FILE_REQUEST_FILTER = Object.freeze({
  urls: ['file://*/*', 'http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'],
  types: Object.freeze([
    'mainFrame', 'subFrame', 'stylesheet', 'script', 'image', 'font', 'object',
    'xhr', 'ping', 'cspReport', 'media', 'webSocket',
  ]),
});

const WEB_URL = /^(?:https?|wss?):/i;

/**
 * Cancel every file: request on the session that names a remote host, and every
 * web request for a frame's document: no frame of the app shows a web page, so
 * this backs up the navigation guard of the main window. Electron keeps one
 * onBeforeRequest listener per session; nothing else registers one on the
 * default session (the browser tool filters its own partitions).
 */
function installRemoteFileRequestFilter({ session, log = () => {} }) {
  if (!session?.webRequest || typeof session.webRequest.onBeforeRequest !== 'function') return false;
  session.webRequest.onBeforeRequest(FILE_REQUEST_FILTER, (details, callback) => {
    if (details?.resourceType === 'subFrame' && WEB_URL.test(String(details.url))) {
      log('WARN', 'session.frame_web_request_blocked');
      callback({ cancel: true });
      return;
    }
    if (!isRemoteFileUrl(details?.url)) {
      callback({});
      return;
    }
    log('WARN', 'session.remote_file_request_blocked', {
      resourceType: String(details?.resourceType || '').slice(0, 40),
    });
    callback({ cancel: true });
  });
  return true;
}

/**
 * Everything main.js pins on session.defaultSession at app-ready, in order:
 * the deny-by-default web-permission guard (before the main window loads any
 * model/user-authored content — Electron's out-of-the-box behavior grants
 * camera/mic/geolocation/etc.), the remote-file and framed-web-page filter, the
 * display-media source picker, the jenny-artifact:// one-shot document
 * protocol for the sandboxed HTML preview frame, and the jenny-sketch:// scheme
 * that serves the sandboxed sketch frame's three files. Both schemes'
 * privileges are registered separately at module load in main.js
 * (registerFramePrivilegedSchemes) because Electron rejects privileged-scheme
 * registration once the app is ready.
 *
 * Returns the display-media handler so main.js can thread it into IPC
 * registration and the awaited shutdown disposal path.
 */
function installDefaultSessionWiring({
  session, desktopCapturer, ipcMain, sendBridgeEvent, log, authorization = {}, getMainWindow = null, getShellConfigService = null, env = process.env,
}) {
  // Dictation's microphone gate reads the flag (user override included) on every request, so turning
  // dictation off in Settings closes the microphone without a restart.
  const isMicrophoneEnabled = () => typeof getShellConfigService === 'function'
    && buildFeatureFlags(env, getShellConfigService()?.getState?.()?.featureOverrides || {}).dictation !== false;
  installDefaultSessionPermissionGuard({ session, log, getMainWindow, isMicrophoneEnabled });
  installRemoteFileRequestFilter({ session, log });
  const displayMediaSourceHandler = createDisplayMediaSourceHandler({
    desktopCapturer,
    sendToRenderer: (payload) => sendBridgeEvent('displayMediaPicker.onRequest', payload),
    sendCancel: (payload) => sendBridgeEvent('displayMediaPicker.onCancel', payload),
    log,
    // The capture gate (row 197 S1): only the main window's main frame captures.
    isTrustedRequest: (request) => isMainFrameCaptureRequest({ request, getMainWindow }),
  });
  displayMediaSourceHandler.installHandler(session);
  createArtifactFrameProtocol({ log }).install({ sessionRef: session, ipcMainLike: ipcMain, authorization });
  createSketchFrameProtocol({ log }).install({ sessionRef: session });
  return { displayMediaSourceHandler };
}

module.exports = {
  installDefaultSessionWiring, installRemoteFileRequestFilter, isRemoteFileUrl, FILE_REQUEST_FILTER,
};
