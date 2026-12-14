'use strict';

// Artifact workspace constants, name/extension normalisation and the renderer-safe artifact
// shape. Split out of artifact-workspace-service.js (row 236 W3.4); that service re-exports
// the constants it always exported.
const path = require('path');
const crypto = require('crypto');

const {
  normalizeArtifactKind,
  normalizeLanguage,
} = require('./artifact-metadata-utils');
const {
  ARTIFACT_ERROR_CODES,
  artifactError,
} = require('./artifact-workspace-errors');

const MAX_EDITABLE_BYTES = 512 * 1024;
const RASTER_IMAGE_MIMES = new Map([['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.webp', 'image/webp'], ['.gif', 'image/gif'], ['.bmp', 'image/bmp']]);
const MAX_BINARY_ARTIFACT_BYTES = 10 * 1024 * 1024;
const MAX_BRANCH_CLONE_TOTAL_BYTES = 128 * 1024 * 1024;
const MAX_BRANCH_CLONE_ENTRIES = 5000;
const SESSION_ARTIFACT_ROOT = path.join('.jenny', 'artifacts');
const REDACTED_PATH_TOKEN = '[redacted:path]';
const IMAGE_PREVIEW_DATA_URL_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
]);
const EXTENSION_PATTERN = /^\.[a-z0-9]+(?:[._-][a-z0-9]+)*$/;

function slugify(value, fallback = 'artifact') {
  const normalized = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return normalized || fallback;
}

function sanitizeSessionId(sessionId) {
  const normalized = String(sessionId || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!normalized) {
    throw artifactError(
      ARTIFACT_ERROR_CODES.INVALID_SESSION,
      'A valid session id is required for artifact operations.'
    );
  }
  return normalized;
}

function buildArtifactId(sessionId, fileName) {
  const seed = crypto.randomBytes(4).toString('hex');
  return `artifact_file_${sanitizeSessionId(sessionId)}_${slugify(fileName, 'file')}_${seed}`;
}

function normalizeExtension(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (!normalized) {
    return '';
  }
  const candidate = normalized.startsWith('.') ? normalized : `.${normalized}`;
  if (!EXTENSION_PATTERN.test(candidate)) {
    throw artifactError(
      ARTIFACT_ERROR_CODES.EXTENSION_INVALID,
      'Artifact extension must be a simple file extension.'
    );
  }
  return candidate;
}

function isRedactedArtifactPath(value) {
  return String(value || '').trim() === REDACTED_PATH_TOKEN;
}

function isDataUrlPreviewMimeType(value) {
  return IMAGE_PREVIEW_DATA_URL_MIME_TYPES.has(String(value || '').trim().toLowerCase());
}

function toRendererSafeArtifact(artifact) {
  if (!artifact || typeof artifact !== 'object') {
    return artifact;
  }
  return {
    ...artifact,
    absolute_path: String(artifact.absolute_path || '').trim() ? REDACTED_PATH_TOKEN : '',
  };
}

function isPathInside(pathImpl, parentPath, childPath) {
  const relative = pathImpl.relative(parentPath, childPath);
  return !relative.startsWith('..') && !pathImpl.isAbsolute(relative);
}

function getEditableStateForContent(content) {
  return Buffer.byteLength(String(content || ''), 'utf8') <= MAX_EDITABLE_BYTES;
}

function extensionForArtifact({ artifactKind, language, extension, fileName }) {
  const explicitExtension = normalizeExtension(extension);
  if (explicitExtension) {
    return explicitExtension;
  }
  const fileNameExtension = path.extname(String(fileName || '').trim()).toLowerCase();
  if (fileNameExtension) {
    return fileNameExtension;
  }
  const normalizedLanguage = normalizeLanguage(language);
  const normalizedKind = normalizeArtifactKind(artifactKind);
  if (normalizedKind === 'image') {
    return '.png';
  }
  switch (normalizedLanguage) {
    case 'markdown':
      return '.md';
    case 'javascript':
      return '.js';
    case 'typescript':
      return '.ts';
    case 'python':
      return '.py';
    case 'powershell':
      return '.ps1';
    case 'shell':
    case 'bash':
      return '.sh';
    case 'json':
      return '.json';
    case 'html':
      return '.html';
    case 'css':
      return '.css';
    case 'yaml':
      return '.yml';
    case 'toml':
      return '.toml';
    case 'sql':
      return '.sql';
    default:
      return normalizedKind === 'script' ? '.txt' : '.md';
  }
}

function extensionForMimeType(mimeType) {
  const normalized = String(mimeType || '').trim().toLowerCase();
  if (normalized === 'image/png') return '.png';
  if (normalized === 'image/jpeg' || normalized === 'image/jpg') return '.jpg';
  if (normalized === 'image/webp') return '.webp';
  return '';
}

function normalizeFileStem(value, fallback) {
  const normalized = slugify(value, fallback);
  return normalized || fallback;
}

module.exports = {
  MAX_EDITABLE_BYTES,
  RASTER_IMAGE_MIMES,
  MAX_BINARY_ARTIFACT_BYTES,
  MAX_BRANCH_CLONE_TOTAL_BYTES,
  MAX_BRANCH_CLONE_ENTRIES,
  SESSION_ARTIFACT_ROOT,
  sanitizeSessionId,
  buildArtifactId,
  normalizeExtension,
  isRedactedArtifactPath,
  isDataUrlPreviewMimeType,
  toRendererSafeArtifact,
  isPathInside,
  getEditableStateForContent,
  extensionForArtifact,
  extensionForMimeType,
  normalizeFileStem,
};
