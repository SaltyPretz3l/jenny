const fs = require('fs');
const path = require('path');
const { isChildPath } = require('./backend/path-utils');
const { sameFileIdentity } = require('./versioned-workspace-file-bytes');
const { t } = require('./i18n-main');
const { isSensitiveBasename, isSensitiveProfileDirectoryName } = require('./tools/sensitive-paths');

const {
  AUDIO_EXTENSION_TO_MIME,
  createAttachmentId,
  IMAGE_EXTENSION_TO_MIME,
  MAX_AUDIO_SIZE_BYTES,
  MAX_IMAGE_SIZE_BYTES,
} = require('./attachment-asset-store');
const {
  collectAssetPaths,
  collectImageAssetPaths,
  hasAssetAttachment,
  isAudioAttachment,
  isImageAttachment,
  isTextAttachment,
  isVideoAttachment,
  normalizeAttachmentMetadata,
  normalizeAttachmentMetadataList,
} = require('./attachment-metadata');

const MAX_ATTACHMENTS = 20;
const MAX_FILE_SIZE_BYTES = 5_000_000;
const MAX_FILE_CHARS = 120_000;
const MAX_TOTAL_CHARS = 400_000;
const DEFAULT_CHARS_PER_TOKEN = 3.5;
const DEFAULT_REPLY_RESERVE_TOKENS = 2_048;
const TRUNCATION_MARKER = '\n...[truncated]';

function sliceTextToBudget(value, limit) {
  const safeLimit = Math.max(0, Math.floor(limit));
  const marker = TRUNCATION_MARKER.slice(0, safeLimit);
  const slice = String(value || '').slice(0, Math.max(0, safeLimit - marker.length)).trimEnd();
  return {
    text: `${slice}${marker}`,
    deliveredSourceChars: slice.length,
  };
}

function truncateTextToLimit(value, limit) {
  return sliceTextToBudget(value, limit).text;
}

const ALLOWED_TEXT_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.js',
  '.cjs',
  '.mjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.json',
  '.css',
  '.html',
  '.htm',
  '.xml',
  '.yaml',
  '.yml',
  '.toml',
  '.ini',
  '.cfg',
  '.py',
  '.rb',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.c',
  '.cc',
  '.cpp',
  '.h',
  '.hpp',
  '.cs',
  '.php',
  '.sh',
  '.ps1',
  '.sql',
  '.csv',
  '.log',
]);

const ALLOWED_IMAGE_EXTENSIONS = new Set(IMAGE_EXTENSION_TO_MIME.keys());
const ALLOWED_AUDIO_EXTENSIONS = new Set(AUDIO_EXTENSION_TO_MIME.keys());

function sanitizePromptName(filePath, cwd) {
  const absolutePath = path.resolve(String(filePath || ''));
  const baseName = path.basename(absolutePath);
  if (!cwd) {
    return baseName;
  }

  const relativePath = path.relative(path.resolve(cwd), absolutePath);
  if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
    return baseName;
  }
  return relativePath.replace(/\\/g, '/');
}

function isBinaryBuffer(buffer) {
  if (!Buffer.isBuffer(buffer)) {
    return false;
  }
  const scanLength = Math.min(buffer.length, 8_192);
  for (let index = 0; index < scanLength; index += 1) {
    if (buffer[index] === 0) {
      return true;
    }
  }
  return false;
}

function coerceReason(value, fallback) {
  const token = String(value || '').trim();
  return token || fallback;
}

function pathSegments(filePath) {
  return path.resolve(String(filePath || ''))
    .split(/[\\/]+/)
    .filter(Boolean)
    .map((segment) => segment.toLowerCase());
}

const ATTACHMENT_CREDENTIAL_BASENAMES = new Set(['auth.json', 'cookies']);

function isBrowserProfilePath(segments) {
  if (segments.includes('appdata')) {
    if (segments.includes('mozilla') && segments.includes('firefox')) return true;
    if (segments.includes('opera software')) return true;
    if (segments.includes('user data') && (
      (segments.includes('google') && segments.includes('chrome'))
      || (segments.includes('microsoft') && segments.includes('edge'))
      || (segments.includes('bravesoftware') && segments.includes('brave-browser'))
      || segments.includes('chromium')
      || segments.includes('vivaldi')
    )) return true;
  }
  if (segments.includes('library') && segments.includes('application support')) {
    if (segments.includes('firefox') || segments.includes('mozilla')
      || segments.includes('google') || segments.includes('chrome')
      || segments.includes('microsoft edge') || segments.includes('bravesoftware')
      || segments.includes('chromium') || segments.includes('vivaldi')
      || segments.includes('com.operasoftware.opera')) return true;
  }
  if (segments.includes('.mozilla')) return true;
  return false;
}

function isInsideProjectSubdirectory(absolutePath, cwd) {
  if (!cwd) return false;
  const resolvedCwd = path.resolve(String(cwd));
  const rel = path.relative(resolvedCwd, absolutePath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  const relDirs = rel.split(/[\\/]+/).slice(0, -1);
  // Require at least one non-hidden subdirectory so root-level Composer auth.json stays sensitive (JB-142).
  return relDirs.length > 0 && !relDirs.some((segment) => segment.startsWith('.'));
}

function isSensitiveAttachmentPath(filePath, options = {}) {
  const absolutePath = path.resolve(String(filePath || ''));
  const segments = pathSegments(absolutePath);
  const baseName = path.basename(absolutePath).toLowerCase();
  if (!absolutePath || !baseName) {
    return false;
  }

  if (segments.some((segment) => isSensitiveProfileDirectoryName(segment))) {
    return true;
  }

  if (isBrowserProfilePath(segments)) {
    return true;
  }

  // Core tier always applies; exact auth.json / cookies (JB-095) also apply outside the
  // active project, at the project root (Composer auth.json, JB-142), or inside hidden
  // subdirectories, while ordinary nested files like locales/en/auth.json stay attachable (JB-123).
  if (isSensitiveBasename(baseName)) {
    return true;
  }
  const foldedBase = baseName.normalize('NFKC').toUpperCase().toLowerCase();
  if (baseName === 'auth.json' || foldedBase === 'auth.json') {
    return !isInsideProjectSubdirectory(absolutePath, options.cwd);
  }
  return ATTACHMENT_CREDENTIAL_BASENAMES.has(baseName)
    || ATTACHMENT_CREDENTIAL_BASENAMES.has(foldedBase);
}

function createRejectedEntry(filePath, reason, extra = {}) {
  return {
    path: path.resolve(String(filePath || '')),
    displayName: path.basename(String(filePath || '')) || 'Attachment',
    reason: coerceReason(reason, 'Attachment could not be prepared.'),
    ...extra,
  };
}

function isImageExtension(extension) {
  return ALLOWED_IMAGE_EXTENSIONS.has(String(extension || '').trim().toLowerCase());
}

function isAudioExtension(extension) {
  return ALLOWED_AUDIO_EXTENSIONS.has(String(extension || '').trim().toLowerCase());
}

function normalizeTextAttachmentEntry({ absolutePath, cwd, sizeBytes, text, truncated, truncatedFromChars }) {
  return {
    id: createAttachmentId('attachment'),
    kind: 'text',
    path: absolutePath,
    displayName: path.basename(absolutePath),
    promptName: sanitizePromptName(absolutePath, cwd),
    extension: path.extname(absolutePath).toLowerCase(),
    sizeBytes,
    text,
    charCount: text.length,
    truncated,
    truncatedFromChars,
  };
}

function prepareAttachmentEntries(filePaths, options = {}) {
  const cwd = options.cwd ? path.resolve(options.cwd) : '';
  const assetStore = options.assetStore || null;
  const textCharLimit = options.textCharLimit ?? MAX_FILE_CHARS;
  const accepted = [];
  const rejected = [];
  const seenPaths = new Set();

  for (const rawPath of Array.isArray(filePaths) ? filePaths : []) {
    if (accepted.length >= MAX_ATTACHMENTS) {
      rejected.push(createRejectedEntry(rawPath, `Attachment limit reached (${MAX_ATTACHMENTS} files max).`));
      continue;
    }

    const absolutePath = path.resolve(String(rawPath || ''));
    if (!absolutePath || seenPaths.has(absolutePath)) {
      continue;
    }
    seenPaths.add(absolutePath);

    const extension = path.extname(absolutePath).toLowerCase();

    if (isSensitiveAttachmentPath(absolutePath, { cwd })) {
      rejected.push(
        createRejectedEntry(
          absolutePath,
          'Sensitive credential or browser-profile files cannot be attached.',
          { extension }
        )
      );
      continue;
    }

    let stats;
    try {
      stats = fs.statSync(absolutePath);
    } catch (error) {
      rejected.push(createRejectedEntry(absolutePath, error.message || 'Attachment is unavailable.'));
      continue;
    }

    if (!stats.isFile()) {
      rejected.push(createRejectedEntry(absolutePath, 'Only files can be attached.', { extension }));
      continue;
    }

    if (isImageExtension(extension)) {
      if (stats.size > MAX_IMAGE_SIZE_BYTES) {
        rejected.push(
          createRejectedEntry(absolutePath, 'Image exceeds the 10 MB attachment limit.', {
            extension,
            sizeBytes: stats.size,
          })
        );
        continue;
      }
      if (!assetStore || typeof assetStore.saveImportedImage !== 'function') {
        rejected.push(
          createRejectedEntry(absolutePath, 'Image attachments are not available in this shell context.', {
            extension,
            sizeBytes: stats.size,
          })
        );
        continue;
      }
      try {
        accepted.push({
          ...assetStore.saveImportedImage(absolutePath, { sourceKind: 'file' }),
          path: absolutePath,
        });
      } catch (error) {
        rejected.push(
          createRejectedEntry(absolutePath, error.message || 'Image attachment could not be prepared.', {
            extension,
            sizeBytes: stats.size,
          })
        );
      }
      continue;
    }

    if (isAudioExtension(extension)) {
      // Owner decision 2026-08-24: audio was stored but never delivered to the
      // model, so intake rejects it honestly instead of accepting a clip the
      // assistant can never hear. Historical audio attachments still render
      // and export/import unchanged.
      rejected.push(
        createRejectedEntry(
          absolutePath,
          'Audio attachments are not supported. Jenny cannot listen to audio, so the clip would never reach the model.',
          { extension, sizeBytes: stats.size }
        )
      );
      continue;
    }

    if (!ALLOWED_TEXT_EXTENSIONS.has(extension)) {
      rejected.push(
        createRejectedEntry(
          absolutePath,
          'Unsupported attachment type. Only supported text files and images can be attached.',
          { extension }
        )
      );
      continue;
    }

    let buffer;
    try {
      options.assertAuthority?.();
      // The native resolver expands a Windows 8.3 short name (DOCKER~1), so the credential-folder check sees the real name.
      const readPath = fs.realpathSync.native(absolutePath);
      let realCwd = cwd;
      if (cwd) {
        try { realCwd = fs.realpathSync.native(cwd); } catch { realCwd = cwd; }
      }
      if (isSensitiveAttachmentPath(readPath, { cwd: realCwd })) throw new Error('Sensitive credential or browser-profile files cannot be attached.');
      if (Object.hasOwn(options, 'textRoot') && (!options.textRoot
        || !isChildPath(fs.realpathSync.native(options.textRoot), readPath))) {
        throw new Error(t('main.attachments.outsideProject', 'File is outside this session’s project folder, so it cannot be attached.'));
      }
      const beforeOpen = fs.statSync(readPath);
      const fileDescriptor = fs.openSync(readPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      try {
        options.assertAuthority?.();
        if (!sameFileIdentity(beforeOpen, fs.fstatSync(fileDescriptor))
          || fs.realpathSync.native(absolutePath) !== readPath
          || !beforeOpen.isFile()) throw new Error(t('error.tool.fileChangedSinceRead', 'File changed since last read; re-read and retry.'));
        const boundedBuffer = Buffer.allocUnsafe(MAX_FILE_SIZE_BYTES + 1);
        let bytesRead = 0;
        while (bytesRead < boundedBuffer.length) {
          const chunkSize = fs.readSync(
            fileDescriptor,
            boundedBuffer,
            bytesRead,
            boundedBuffer.length - bytesRead,
            null
          );
          if (chunkSize === 0) {
            break;
          }
          bytesRead += chunkSize;
        }
        buffer = boundedBuffer.subarray(0, bytesRead);
        options.assertAuthority?.();
        if (fs.realpathSync.native(absolutePath) !== readPath) throw new Error(t('error.tool.fileChangedSinceRead', 'File changed since last read; re-read and retry.'));
      } finally {
        fs.closeSync(fileDescriptor);
      }
    } catch (error) {
      rejected.push(createRejectedEntry(absolutePath, error.message || 'Attachment could not be read.'));
      continue;
    }

    if (buffer.length > MAX_FILE_SIZE_BYTES) {
      rejected.push(
        createRejectedEntry(absolutePath, `File exceeds the ${Math.round(MAX_FILE_SIZE_BYTES / 1_000_000)} MB attachment limit.`, {
          extension,
          sizeBytes: buffer.length,
        })
      );
      continue;
    }

    if (isBinaryBuffer(buffer)) {
      rejected.push(
        createRejectedEntry(absolutePath, 'Binary files are not supported for text attachments.', {
          extension,
          sizeBytes: buffer.length,
        })
      );
      continue;
    }

    let text = buffer.toString('utf8').replace(/\r\n/g, '\n');
    let truncated = false;
    let truncatedFromChars = text.length;
    if (text.length > textCharLimit) {
      text = truncateTextToLimit(text, textCharLimit);
      truncated = true;
    }

    accepted.push(
      normalizeTextAttachmentEntry({
        absolutePath,
        cwd,
        sizeBytes: buffer.length,
        text,
        truncated,
        truncatedFromChars,
      })
    );
  }

  return { accepted, rejected };
}

function resolveTokenBudgetChars(options = {}) {
  const windowTokens = Number(options.contextWindowTokens);
  if (!Number.isFinite(windowTokens) || windowTokens <= 0) {
    return { availableTokens: null, tokenCharLimit: null };
  }
  const instructionsTokens = Math.max(0, Number(options.instructionsTokens || 0) || 0);
  const historyTokens = Math.max(0, Number(options.historyTokens || 0) || 0);
  const toolsTokens = Math.max(0, Number(options.toolsTokens || 0) || 0);
  const replyReserveTokens = options.replyReserveTokens != null
    ? Math.max(0, Number(options.replyReserveTokens) || 0)
    : DEFAULT_REPLY_RESERVE_TOKENS;
  const charsPerToken = Number.isFinite(Number(options.charsPerToken)) && Number(options.charsPerToken) > 0
    ? Number(options.charsPerToken)
    : DEFAULT_CHARS_PER_TOKEN;
  const availableTokens = Math.max(
    0,
    Math.floor(windowTokens - instructionsTokens - historyTokens - toolsTokens - replyReserveTokens)
  );
  return {
    availableTokens,
    tokenCharLimit: Math.floor(availableTokens * charsPerToken),
  };
}

function budgetAttachmentEntries(entries, options = {}) {
  const configuredCharLimit = Math.max(Number(options.totalCharLimit ?? MAX_TOTAL_CHARS), 0);
  const { availableTokens, tokenCharLimit } = resolveTokenBudgetChars(options);
  const totalCharLimit = tokenCharLimit === null
    ? configuredCharLimit
    : Math.min(configuredCharLimit, tokenCharLimit);
  const accepted = [];
  const skipped = [];
  let remaining = totalCharLimit;
  let usedChars = 0;

  const pushSkipped = (entry, startChar, fullChars, skippedReason) => {
    skipped.push({
      ...entry,
      deliveredChars: 0,
      totalChars: fullChars,
      omittedChars: Math.max(0, fullChars - startChar),
      deliveredRange: { startChar, endChar: startChar },
      hasRemaining: fullChars > startChar,
      skippedReason,
    });
  };
  const budgetReason = availableTokens !== null
    ? 'Model context window budget exhausted for attachments.'
    : 'Total attachment budget exhausted.';

  for (const entry of Array.isArray(entries) ? entries : []) {
    if (isImageAttachment(entry) || isAudioAttachment(entry) || isVideoAttachment(entry)) {
      accepted.push({ ...entry, budgetTruncated: false });
      continue;
    }

    const rawText = String(entry && entry.text ? entry.text : '');
    const startChar = Math.max(0, Math.floor(Number(entry?.startChar) || 0));
    const fullChars = Math.max(rawText.length, Number(entry?.truncatedFromChars) || 0, Number(entry?.totalChars) || 0);
    const text = startChar > 0 && entry?.offsetApplied !== true
      ? rawText.slice(startChar)
      : rawText;
    const preTruncated = entry?.truncated === true && text.endsWith(TRUNCATION_MARKER);
    const rawSourceText = preTruncated ? text.slice(0, text.length - TRUNCATION_MARKER.length) : text;
    if (!text) {
      pushSkipped(entry, startChar, fullChars, 'Attachment content is empty.');
      continue;
    }
    if (remaining <= 0) {
      pushSkipped(entry, startChar, fullChars, budgetReason);
      continue;
    }

    if (text.length <= remaining) {
      const deliveredSourceChars = rawSourceText.length;
      const endChar = Math.min(fullChars, startChar + deliveredSourceChars);
      const omitted = Math.max(0, fullChars - endChar);
      accepted.push({
        ...entry,
        text,
        charCount: text.length,
        budgetTruncated: false,
        deliveredChars: deliveredSourceChars,
        totalChars: fullChars,
        omittedChars: omitted,
        deliveredRange: { startChar, endChar },
        hasRemaining: omitted > 0,
      });
      remaining -= text.length;
      usedChars += text.length;
      continue;
    }

    if (remaining <= TRUNCATION_MARKER.length) {
      pushSkipped(entry, startChar, fullChars, budgetReason);
      remaining = 0;
      continue;
    }

    const { text: truncatedText, deliveredSourceChars } = sliceTextToBudget(rawSourceText, remaining);
    const endChar = Math.min(fullChars, startChar + deliveredSourceChars);
    const omitted = Math.max(0, fullChars - endChar);
    accepted.push({
      ...entry,
      text: truncatedText,
      charCount: truncatedText.length,
      truncated: true,
      budgetTruncated: true,
      deliveredChars: deliveredSourceChars,
      totalChars: fullChars,
      omittedChars: omitted,
      deliveredRange: { startChar, endChar },
      hasRemaining: omitted > 0,
    });
    remaining = 0;
    usedChars += truncatedText.length;
  }

  return {
    accepted,
    skipped,
    usedChars,
    remainingChars: remaining,
    deliverySummary: {
      totalFiles: accepted.length + skipped.length,
      deliveredFiles: accepted.length,
      truncatedFiles: accepted.filter((item) => item.truncated === true || item.hasRemaining === true).length,
      skippedFiles: skipped.length,
      availableTokens,
      effectiveCharBudget: totalCharLimit,
      usedChars,
      remainingChars: remaining,
    },
  };
}

module.exports = {
  truncateTextToLimit,
  ALLOWED_AUDIO_EXTENSIONS,
  ALLOWED_IMAGE_EXTENSIONS,
  ALLOWED_TEXT_EXTENSIONS,
  MAX_ATTACHMENTS,
  MAX_AUDIO_SIZE_BYTES,
  MAX_FILE_CHARS,
  MAX_FILE_SIZE_BYTES,
  MAX_IMAGE_SIZE_BYTES,
  MAX_TOTAL_CHARS,
  budgetAttachmentEntries,
  collectAssetPaths,
  collectImageAssetPaths,
  createRejectedEntry,
  hasAssetAttachment,
  isSensitiveAttachmentPath,
  isAudioAttachment,
  isImageAttachment,
  isTextAttachment,
  isVideoAttachment,
  normalizeAttachmentMetadata,
  normalizeAttachmentMetadataList,
  prepareAttachmentEntries,
};
