'use strict';

// Row 224 Track C (the IDE language servers spec): the fixed
// protocol parts of the language-server host (services/workspace-lsp-host.js): what this
// client tells a server it can take, the server requests answered with null, the shapes of a
// pulled diagnostics report, and the small helpers both the host and its tests use.
// Pure: no state, no I/O.

const { fileURLToPath, pathToFileURL } = require('node:url');

const ANSWER_NULL = new Set([
  'client/registerCapability', 'client/unregisterCapability', 'window/workDoneProgress/create', 'window/showMessageRequest',
  'workspace/diagnostic/refresh', 'workspace/semanticTokens/refresh', 'workspace/inlayHint/refresh', 'workspace/codeLens/refresh',
]);
const PULL_KINDS = new Set(['full', 'unchanged']);

// What this client can take: the editor features of slices C2 and C3, nothing more.
// Positions are UTF-16 (Monaco's columns). Workspace edits carry text edits only; a
// server that wants to create, rename or delete a file is refused by the editor.
const CLIENT_CAPABILITIES = Object.freeze({
  general: { positionEncodings: ['utf-16'] },
  workspace: {
    configuration: true,
    workspaceFolders: true,
    applyEdit: true,
    workspaceEdit: { documentChanges: true, resourceOperations: [], failureHandling: 'abort' },
    symbol: { dynamicRegistration: false, resolveSupport: { properties: ['location.range'] } },
    executeCommand: { dynamicRegistration: false },
    diagnostics: { refreshSupport: true },
  },
  window: { workDoneProgress: false },
  textDocument: {
    synchronization: { didSave: true, willSave: false, dynamicRegistration: false },
    publishDiagnostics: { relatedInformation: true, versionSupport: true, codeDescriptionSupport: true, tagSupport: { valueSet: [1, 2] } },
    diagnostic: { dynamicRegistration: false, relatedDocumentSupport: false },
    hover: { contentFormat: ['markdown', 'plaintext'] },
    completion: {
      contextSupport: true,
      completionItem: {
        snippetSupport: true,
        documentationFormat: ['markdown', 'plaintext'],
        labelDetailsSupport: true,
        insertReplaceSupport: true,
        deprecatedSupport: true,
        tagSupport: { valueSet: [1] },
        resolveSupport: { properties: ['documentation', 'detail', 'additionalTextEdits'] },
      },
      completionList: { itemDefaults: ['commitCharacters', 'editRange', 'insertTextFormat', 'data'] },
    },
    signatureHelp: {
      contextSupport: true,
      signatureInformation: { documentationFormat: ['markdown', 'plaintext'], parameterInformation: { labelOffsetSupport: true }, activeParameterSupport: true },
    },
    definition: { linkSupport: true },
    references: {},
    rename: { prepareSupport: true },
    documentSymbol: { hierarchicalDocumentSymbolSupport: true },
    formatting: {},
    rangeFormatting: {},
    codeAction: {
      codeActionLiteralSupport: { codeActionKind: { valueSet: ['quickfix'] } },
      isPreferredSupport: true,
      resolveSupport: { properties: ['edit'] },
      dataSupport: true,
    },
  },
});

function fail(code, extra) {
  return { ok: false, code: String(code || 'failed'), ...extra };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The `file:` URI for an absolute path. */
function pathToUri(file) {
  return pathToFileURL(file).href;
}

/** The path a `file:` URI names (servers send `file:///g%3A/...` as readily as `file:///G:/...`), or null. */
function uriToPath(uri) {
  try {
    return typeof uri === 'string' && uri.startsWith('file:') ? fileURLToPath(uri) : null;
  } catch (_error) {
    return null;
  }
}

// The value at a dotted `section` of `settings`, or null.
function settingAt(settings, section) {
  let value = settings ?? null;
  if (typeof section !== 'string' || section === '') return value;
  for (const part of section.split('.')) {
    if (!isPlainObject(value) || !Object.hasOwn(value, part)) return null;
    value = value[part];
  }
  return value ?? null;
}

// The editor's answer to a server's `workspace/applyEdit` (through `onApplyEdit`), or a
// refusal; never longer than `timeoutMs`.
async function applyEditAnswer(onApplyEdit, root, language, params, timeoutMs) {
  if (typeof onApplyEdit !== 'function' || !isPlainObject(params?.edit)) {
    return { result: { applied: false, failureReason: 'Edits are applied from the editor.' } };
  }
  let timer = null;
  const timedOut = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ applied: false, failureReason: 'No answer from the editor.' }), timeoutMs);
    timer.unref?.();
  });
  try {
    const answer = await Promise.race([Promise.resolve().then(() => onApplyEdit(root, language, params)), timedOut]);
    const applied = answer?.applied === true;
    return { result: applied ? { applied } : { applied, failureReason: String(answer?.failureReason || 'Not applied.').slice(0, 300) } };
  } catch (_error) {
    return { result: { applied: false, failureReason: 'Not applied.' } };
  } finally {
    clearTimeout(timer);
  }
}

// Whether a server asked to hear about saves (`textDocumentSync.save`), and with the text.
function saveOptions(capabilities) {
  const sync = capabilities?.textDocumentSync;
  if (!isPlainObject(sync) || !sync.save) return null;
  return { includeText: isPlainObject(sync.save) && sync.save.includeText === true };
}

module.exports = {
  ANSWER_NULL, CLIENT_CAPABILITIES, PULL_KINDS, applyEditAnswer, fail, isPlainObject, pathToUri, saveOptions, settingAt, uriToPath,
};
