(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-tool-shell-utils'), require('./renderer-monitor-tool-utils'), require('./renderer-error-recovery-utils'), require('../inventory/codeblock'), require('../inventory/badge'), require('../inventory/action-button'), require('./renderer-file-diff-view'), require('./renderer-file-diff-bindings'), require('./renderer-code-highlight'));
    return;
  }
  root.rendererToolDetailBody = factory(root.toolShellUtils || {}, root.rendererMonitorToolUtils || {}, root.rendererErrorRecoveryUtils || {}, root.inventoryCodeBlock || {}, root.inventoryBadge || null, root.inventoryActionButton || null, root.rendererFileDiffView || {}, root.rendererFileDiffBindings || {}, root.rendererCodeHighlight || {});
})(typeof globalThis !== 'undefined' ? globalThis : this, function (toolShellUtils, monitorToolUtils, errorRecoveryUtils, inventoryCodeBlock, inventoryBadge, inventoryActionButton, fileDiffView, fileDiffBindings, codeHighlight) {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  const TOOL_DETAIL_PREVIEW_MAX_CHARS = 10000;
  const TOOL_DETAIL_REGISTRY_MAX_ENTRIES = 200;
  const TOOL_DETAIL_REGISTRY_MAX_BYTES = 8 * 1024 * 1024;
  const TOOL_DETAIL_CLAMP_LINE_FLOOR = 10;
  const PRETTY_CACHE_MAX_ENTRIES = 200;
  // Copy-all / Show-more text of clamped and capped sections only (a short
  // section copies its own DOM text). Entries remember their chat session.
  const fullTextRegistry = new Map();
  // Pretty-print memo (source -> pretty text, json flag), separate from the
  // copy registry so short sections never enter it.
  const prettyCache = new Map();
  const utf8Encoder = typeof TextEncoder === 'function' ? new TextEncoder() : null;
  let fullTextRegistryBytes = 0;
  let activeRegistrySession = '';
  let defaultBuilder = null;

  function utf8Bytes(value) {
    const text = String(value == null ? '' : value);
    if (utf8Encoder) {
      return utf8Encoder.encode(text).byteLength;
    }
    if (typeof Buffer !== 'undefined' && typeof Buffer.byteLength === 'function') {
      return Buffer.byteLength(text, 'utf8');
    }
    return unescape(encodeURIComponent(text)).length;
  }

  function countLines(text) {
    let lineCount = 1;
    for (let index = 0; index < text.length; index += 1) {
      if (text.charCodeAt(index) === 10) lineCount += 1;
    }
    return lineCount;
  }

  // A row's copy ids start with its DOM token, 'tool-row-' + the encoded row
  // key, whose first part names the session (tool-call-utils buildToolRowKey).
  function copyIdSession(copyId) {
    const match = /^tool-row-(.+)$/.exec(copyId);
    if (!match) return '';
    try {
      return /^session=([^|]*)\|/.exec(decodeURIComponent(match[1]))?.[1] || '';
    } catch (_error) {
      return '';
    }
  }

  // The entry the budget gives up first: the oldest of another session, so a
  // long chat in one session never evicts the open session's sections.
  function pickEvictionKey(registry) {
    for (const [key, entry] of registry) {
      if (entry.session !== activeRegistrySession) return key;
    }
    return registry.keys().next().value;
  }

  // An evicted capped section can no longer copy or show its full text: its
  // Copy all control leaves rather than silently copying the preview.
  function retireEvictedControls(copyId) {
    const doc = typeof globalThis !== 'undefined' ? globalThis.document : null;
    if (!doc || typeof doc.querySelectorAll !== 'function') return;
    for (const control of doc.querySelectorAll('.tool-detail-copy-all[data-inv-copy-target], .tool-detail-copy-all[data-tool-detail-copy]')) {
      if ((control.getAttribute('data-inv-copy-target') || control.getAttribute('data-tool-detail-copy')) === copyId) control.hidden = true;
    }
  }

  function registerFullText(copyId, text, sourceText) {
    const key = String(copyId || '').trim();
    if (!key) return false;
    const value = String(text == null ? '' : text);
    const session = copyIdSession(key);
    activeRegistrySession = session;
    const existing = fullTextRegistry.get(key);
    if (existing && existing.text === value && existing.source === sourceText) {
      fullTextRegistry.delete(key);
      fullTextRegistry.set(key, existing);
      return true;
    }
    const bytes = utf8Bytes(value);
    if (existing) {
      fullTextRegistryBytes -= existing.bytes;
      fullTextRegistry.delete(key);
    }
    if (bytes > TOOL_DETAIL_REGISTRY_MAX_BYTES) return false;
    fullTextRegistry.set(key, { text: value, bytes, source: sourceText, session });
    fullTextRegistryBytes += bytes;
    while (fullTextRegistry.size > TOOL_DETAIL_REGISTRY_MAX_ENTRIES
      || fullTextRegistryBytes > TOOL_DETAIL_REGISTRY_MAX_BYTES) {
      const evictKey = pickEvictionKey(fullTextRegistry);
      fullTextRegistryBytes -= fullTextRegistry.get(evictKey).bytes;
      fullTextRegistry.delete(evictKey);
      retireEvictedControls(evictKey);
    }
    return fullTextRegistry.has(key);
  }

  function getFullText(copyId) {
    const entry = fullTextRegistry.get(String(copyId || '').trim());
    return entry ? entry.text : null;
  }

  if (inventoryCodeBlock && typeof inventoryCodeBlock.registerCopyTextResolver === 'function') {
    inventoryCodeBlock.registerCopyTextResolver(getFullText);
  }

  // The one DOMPurify config for a Python table (the transcript renderer
  // shares it); a fresh object per call, since DOMPurify may annotate it.
  function sanitizeConfig() {
    return {
      ALLOWED_TAGS: ['div', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'caption'],
      ALLOWED_ATTR: ['class'],
      ALLOW_DATA_ATTR: false,
    };
  }

  function createToolDetailBody(deps) {
    const settings = deps || {};
    const escapeHtml = typeof settings.escapeHtml === 'function'
      ? settings.escapeHtml
      : (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
    const sanitizeHtmlFragment = typeof settings.sanitizeHtmlFragment === 'function'
      ? settings.sanitizeHtmlFragment
      : function sanitizeToolTableHtml(html) {
          const purify = typeof globalThis !== 'undefined' ? globalThis.DOMPurify : null;
          if (!purify || typeof purify.sanitize !== 'function') return '';
          return purify.sanitize(String(html || ''), sanitizeConfig());
        };
    const toolCallUtils = settings.toolCallUtils || {};
    // A builder whose sections never exceed the preview cap (the subagent
    // transcript) passes a no-op so it stays out of the chat's shared registry.
    const register = typeof settings.registerFullText === 'function' ? settings.registerFullText : registerFullText;
    const shellRenderer = toolShellUtils && typeof toolShellUtils.createToolShellRenderer === 'function'
      ? toolShellUtils.createToolShellRenderer({
          escapeHtml,
          toolCallUtils,
          sanitizeHtmlFragment,
          fileDiffView,
          fileDiffBindings,
          codeHighlight,
          actionButton: inventoryActionButton,
        })
      : null;

    let renderUntrustedCompact = false;
    function copyButton(copyId, label, className) {
      const normalizedLabel = String(label || 'Copy');
      const cls = renderUntrustedCompact ? (className || 'tool-detail-copy') : `inv-codeblock-copy ${className || 'tool-detail-copy'}`;
      const dataset = renderUntrustedCompact ? { 'tool-detail-copy': copyId } : { 'inv-copy-target': copyId };
      const title = jt('chat.toolDetail.copyToClipboard', 'Copy to clipboard');
      if (typeof inventoryActionButton === 'function') {
        return inventoryActionButton({ label: normalizedLabel, ariaLabel: normalizedLabel, title, plain: true, className: cls, dataset });
      }
      const attr = renderUntrustedCompact ? `data-tool-detail-copy="${escapeHtml(copyId)}"` : `data-inv-copy-target="${escapeHtml(copyId)}"`;
      return `<span class="${escapeHtml(cls)}" role="button" tabindex="0" ${attr} aria-label="${escapeHtml(normalizedLabel)}" title="${escapeHtml(title)}">${escapeHtml(normalizedLabel)}</span>`;
    }

    function actionButton(label, copyId) {
      const moreLabel = String(label || jt('chat.toolDetail.showMore', 'Show more'));
      if (typeof inventoryActionButton === 'function') {
        return inventoryActionButton({
          label: moreLabel,
          ariaLabel: moreLabel,
          title: jt('chat.toolDetail.showFullOutput', 'Show full output'),
          ariaExpanded: false,
          plain: true,
          className: 'tool-detail-toggle',
          dataset: {
            'tool-detail-toggle': 'true',
            'copy-id': copyId,
            'collapsed-label': moreLabel,
          },
        });
      }
      return `<span class="tool-detail-toggle" role="button" tabindex="0" aria-expanded="false" title="${escapeHtml(jt('chat.toolDetail.showFullOutput', 'Show full output'))}" data-tool-detail-toggle="true" data-copy-id="${escapeHtml(copyId)}" data-collapsed-label="${escapeHtml(moreLabel)}">${escapeHtml(moreLabel)}</span>`;
    }

    function sectionCaption(label, copyId, extraMarkup) {
      return `<div class="tool-call-section-caption"><div class="tool-call-section-kicker${label === 'Error' ? ' tool-call-section-kicker--error' : ''}">${escapeHtml(label)}${extraMarkup || ''}</div>${copyId ? copyButton(copyId, jt('chat.toolDetail.copySection', 'Copy {section}', { section: String(label || 'section').toLowerCase() }), 'tool-detail-copy') : ''}</div>`;
    }

    function formatBytes(bytes) {
      if (bytes < 1024) return `${bytes} B`;
      if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
      return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    }

    // Pretty-prints a bounded JSON object/array and reports whether it was one,
    // so the section's json language needs no second parse; a cached entry for
    // the same source answers both without parsing again.
    function prettyJson(text, copyId) {
      const raw = String(text == null ? '' : text);
      const key = String(copyId || '').trim();
      const cached = prettyCache.get(key);
      if (cached && cached.source === raw) return cached;
      const trimmed = raw.trim();
      let result = { source: raw, text: raw, json: false };
      if ((trimmed.startsWith('{') || trimmed.startsWith('[')) && trimmed.length <= TOOL_DETAIL_PREVIEW_MAX_CHARS) {
        try { result = { source: raw, text: JSON.stringify(JSON.parse(trimmed), null, 2), json: true }; } catch (_error) { /* not JSON: shown as is */ }
      }
      if (key) {
        prettyCache.delete(key);
        prettyCache.set(key, result);
        if (prettyCache.size > PRETTY_CACHE_MAX_ENTRIES) prettyCache.delete(prettyCache.keys().next().value);
      }
      return result;
    }

    function buildShowMoreLabel(lineCount, fullCharCount, previewCharCount) {
      const hiddenLines = Math.max(0, lineCount - TOOL_DETAIL_CLAMP_LINE_FLOOR);
      if (hiddenLines > 0) {
        return jtn('chat.toolDetail.showMoreLines', hiddenLines, { count: hiddenLines.toLocaleString(globalThis.jennyI18n?.tag?.()) }, 'Show {count} more line', 'Show {count} more lines');
      }
      const hiddenChars = Math.max(1, fullCharCount - previewCharCount);
      return jtn('chat.toolDetail.showMoreChars', hiddenChars, { count: hiddenChars.toLocaleString(globalThis.jennyI18n?.tag?.()) }, 'Show {count} more character', 'Show {count} more characters');
    }

    function textSection(label, text, options) {
      const opts = options || {};
      const copyId = String(opts.copyId || '').trim();
      const value = String(text == null ? '' : text);
      const sourceText = (/bash-command/.test(opts.className) && globalThis.toolApprovalFacts?.showInvisible(value)) || value;
      // A pretty section is tagged json exactly when its text parsed as JSON.
      const pretty = opts.pretty === true ? prettyJson(sourceText, copyId) : null;
      const raw = pretty ? pretty.text : sourceText;
      const preview = raw.slice(0, TOOL_DETAIL_PREVIEW_MAX_CHARS);
      const capped = raw.length > TOOL_DETAIL_PREVIEW_MAX_CHARS;
      const fullLineCount = countLines(raw);
      const shouldClamp = capped || fullLineCount > TOOL_DETAIL_CLAMP_LINE_FLOOR;
      // Only a clamped or capped section needs its full text off-DOM.
      const fullTextRegistered = shouldClamp && register(copyId, raw, pretty ? sourceText : undefined);
      const moreLabel = buildShowMoreLabel(fullLineCount, raw.length, preview.length);
      const preClass = String(opts.className || 'tool-call-output');
      const languageId = String(opts.language || (pretty?.json ? 'json' : ''));
      const codeClass = languageId ? ` class="language-${escapeHtml(languageId)}"` : '';
      const highlightAttrs = languageId
        ? ` data-code-highlight="pending" data-language-id="${escapeHtml(languageId)}"`
        : '';
      const outcomeAttr = opts.resultOutcome
        ? ` data-tool-result-outcome="${escapeHtml(opts.resultOutcome)}"`
        : '';
      const footer = shouldClamp && (!capped || fullTextRegistered)
        ? `<div class="tool-detail-more">${actionButton(moreLabel, copyId)}${capped ? `<span aria-hidden="true"> · </span>${copyButton(copyId, jt('chat.toolDetail.copyAll', 'Copy all ({size})', { size: formatBytes(utf8Bytes(raw)) }), 'tool-detail-copy-all')}` : ''}</div>`
        : (capped
            ? '<div class="tool-detail-more tool-detail-limit-note">' + escapeHtml(jt('chat.toolDetail.previewOnlyLimit', 'Preview only · full payload exceeds the in-memory copy limit.')) + '</div>'
            : '');
      const captionCopyId = capped && !fullTextRegistered ? '' : copyId;
      return `<div class="tool-call-section${opts.isError ? ' tool-call-section--error' : ''} inv-codeblock-wrap" data-tool-detail-section="true"${outcomeAttr}>${sectionCaption(label, captionCopyId, opts.captionExtra)}<pre class="${escapeHtml(preClass)}"${shouldClamp ? ' data-detail-clamped="true"' : ''}${capped && fullTextRegistered ? ' data-detail-capped="true"' : ''}><code id="${escapeHtml(copyId)}"${codeClass}${highlightAttrs}>${escapeHtml(preview)}</code></pre>${footer}${opts.trailingMarkup || ''}</div>`;
    }

    function isSingleLineScalar(value) {
      return value === null
        || typeof value === 'boolean'
        || typeof value === 'number'
        || (typeof value === 'string' && !/[\r\n]/.test(value));
    }

    function scalarObject(value) {
      return value && typeof value === 'object' && !Array.isArray(value)
        && Object.keys(value).length > 0
        && Object.values(value).every(isSingleLineScalar);
    }

    function kvSection(label, value, copyId) {
      let hasCappedValue = false;
      let previewCharCount = 0;
      let fullValueCharCount = 0;
      const entries = Object.entries(value || {});
      const rows = entries.map(([key, item]) => {
        const rendered = item === null ? 'null' : String(item);
        const preview = rendered.slice(0, TOOL_DETAIL_PREVIEW_MAX_CHARS);
        const meta = typeof item === 'string'
          ? jtn('chat.toolDetail.charCount', item.length, { count: item.length.toLocaleString(globalThis.jennyI18n?.tag?.()) }, '{count} char', '{count} chars')
          : (typeof item === 'boolean' ? 'bool' : 'num');
        hasCappedValue = hasCappedValue || rendered.length > TOOL_DETAIL_PREVIEW_MAX_CHARS;
        previewCharCount += preview.length;
        fullValueCharCount += rendered.length;
        return `<div class="tool-kv-row"><div class="tool-kv-label">${escapeHtml(key)}</div><div class="tool-kv-value" data-detail-field-key="${escapeHtml(key)}">${escapeHtml(preview)}</div><div class="tool-kv-meta">${escapeHtml(meta)}</div></div>`;
      }).join('');
      const useSharedGrid = shellRenderer && typeof shellRenderer.kvGrid === 'function'
        && entries.every(([, item]) => typeof item !== 'string' || item.length <= 80);
      const fullLineCount = Math.max(entries.length, 1);
      const shouldClamp = hasCappedValue || fullLineCount > TOOL_DETAIL_CLAMP_LINE_FLOOR;
      const fullText = JSON.stringify(value, null, 2);
      const fullTextRegistered = shouldClamp && register(copyId, fullText);
      const gridBody = useSharedGrid ? shellRenderer.kvGrid(value) : (rows ? `<div class="tool-kv-grid">${rows}</div>` : '');
      const grid = gridBody && shouldClamp
        ? gridBody.replace('class="tool-kv-grid"', `class="tool-kv-grid" data-detail-clamped="true"${hasCappedValue && fullTextRegistered ? ' data-detail-capped="true"' : ''}`)
        : gridBody;
      if (!grid) return '';
      const moreLabel = buildShowMoreLabel(fullLineCount, fullValueCharCount, previewCharCount);
      const footer = shouldClamp && (!hasCappedValue || fullTextRegistered)
        ? `<div class="tool-detail-more">${actionButton(moreLabel, copyId)}${hasCappedValue ? `<span aria-hidden="true"> · </span>${copyButton(copyId, jt('chat.toolDetail.copyAll', 'Copy all ({size})', { size: formatBytes(utf8Bytes(fullText)) }), 'tool-detail-copy-all')}` : ''}</div>`
        : (hasCappedValue
            ? '<div class="tool-detail-more tool-detail-limit-note">' + escapeHtml(jt('chat.toolDetail.previewOnlyLimit', 'Preview only · full payload exceeds the in-memory copy limit.')) + '</div>'
            : '');
      return `<div class="tool-call-section inv-codeblock-wrap" data-tool-detail-section="true">${sectionCaption(label, fullTextRegistered || !hasCappedValue ? copyId : '')}${grid}${footer}</div>`;
    }

    function parseInput(model) {
      if (model.input && typeof model.input === 'object' && !Array.isArray(model.input)) {
        return model.input;
      }
      const raw = String(model.inputJson || '').trim();
      if (!raw) return null;
      try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
      } catch (_error) {
        return null;
      }
    }

    // String code / command / content fields get their own block in the tool's language.
    const CODE_INPUT_FIELDS = ['code', 'command', 'content'];

    function codeInputLanguage(model, parsed, key) {
      if (key === 'command') return 'shell';
      if (key === 'code') {
        return String(model.toolKind || model.toolName || '') === 'python_execute'
          ? 'python'
          : codeHighlight?.getLanguageId?.(parsed.language || '') || '';
      }
      return codeHighlight?.getLanguageId?.(parsed.path || parsed.file_path || '') || '';
    }

    function codeInputSections(model, parsed, skip, domToken) {
      if (!parsed) return '';
      return CODE_INPUT_FIELDS
        .filter((key) => !skip.has(key) && typeof parsed[key] === 'string' && parsed[key])
        .map((key) => {
          skip.add(key);
          return textSection(key === 'command' ? 'Command' : 'Input', parsed[key], {
            copyId: `${domToken}-${key}`,
            className: key === 'command' ? 'tool-call-input bash-command' : 'tool-call-input',
            language: codeInputLanguage(model, parsed, key),
          });
        }).join('');
    }

    function inputSections(model, excludedKeys) {
      const parsed = parseInput(model);
      const skip = new Set(Array.isArray(excludedKeys) ? excludedKeys : []);
      const domToken = model.domToken || model.callId || 'tool';
      const codeBlocks = codeInputSections(model, parsed, skip, domToken);
      const filtered = parsed
        ? Object.fromEntries(Object.entries(parsed).filter(([key]) => !skip.has(key)))
        : null;
      if (scalarObject(filtered)) {
        return kvSection(skip.size ? 'Args' : 'Input', filtered, `${domToken}-${skip.size ? 'args' : 'input'}`) + codeBlocks;
      }
      if (filtered && Object.keys(filtered).length > 0) {
        return textSection(skip.size ? 'Args' : 'Input', JSON.stringify(filtered, null, 2), {
          copyId: `${domToken}-${skip.size ? 'args' : 'input'}`,
          className: 'tool-call-input',
          language: 'json',
        }) + codeBlocks;
      }
      if (codeBlocks) return codeBlocks;
      if (model.inputExpected === true && model.inputRecorded === false) {
        return `<div class="tool-call-section">${sectionCaption('Input', '')}<div class="tool-call-empty">${escapeHtml(jt('chat.toolDetail.notRecorded', 'Not recorded.'))}</div></div>`;
      }
      if (!skip.size && model.inputJson && !parsed) {
        return textSection('Input', model.inputJson, {
          copyId: `${domToken}-input`,
          className: 'tool-call-input',
          language: 'json',
        });
      }
      return '';
    }

    // The failure's outcome, error-code chip and retry, shared by the Error
    // section and a Python run's own parsed error section.
    function errorDecorations(model) {
      const outcome = toolCallUtils && typeof toolCallUtils.classifyToolResultOutcome === 'function'
        ? toolCallUtils.classifyToolResultOutcome({
            error_code: model.errorCode,
            is_error: true,
            status: model.status,
          })
        : 'failure';
      if (model.untrustedCompact === true) {
        return { resultOutcome: outcome, captionExtra: '', trailingMarkup: '' };
      }
      const code = String(model.errorCode || '').trim();
      const codeChip = code && code.toLowerCase() !== 'unknown'
        && errorRecoveryUtils && typeof errorRecoveryUtils.buildErrorCodeChip === 'function'
        ? errorRecoveryUtils.buildErrorCodeChip(code, {
            tone: outcome === 'failure' ? 'danger' : 'muted',
            className: 'tool-result-notice-code',
            streamId: model.streamId,
          })
        : '';
      const retry = outcome === 'failure' && model.retryMessageId
        && errorRecoveryUtils && typeof errorRecoveryUtils.buildActionButton === 'function'
        ? `<div class="tool-result-notice-actions">${errorRecoveryUtils.buildActionButton(
            { id: 'retry', label: jt('chat.toolDetail.regenerateResponse', 'Regenerate response'), icon: 'retry' },
            { callId: model.callId, messageId: model.retryMessageId, errorClass: 'tool', primary: true }
          )}</div>`
        : '';
      return { resultOutcome: outcome, captionExtra: codeChip, trailingMarkup: retry };
    }

    function errorBody(model, decorations) {
      const decor = decorations || errorDecorations(model);
      // Prefer outputText because it contains the tool's failure text; resultSummary describes what was run.
      const message = String(model.outputText || model.resultSummary || (decor.resultOutcome === 'stopped' ? jt('chat.toolDetail.toolStopped', 'Tool was stopped') : jt('chat.toolDetail.toolFailed', 'Tool failed')));
      return textSection('Error', message, {
        copyId: `${model.domToken || model.callId || 'tool'}-error`,
        className: 'tool-call-output tool-call-output-error',
        isError: true,
        ...decor,
      });
    }

    // Row 145 C8: a result that parses to { stdout, stderr, exit_code } is what the command body draws; an Error box would repeat it.
    // So is a stopped command's one line, and a stop is no error.
    function drawnByCommandBody(model) {
      const text = String(model.outputText || '').trim();
      if (text && toolCallUtils.statusForToolResult?.({ is_error: true, error_code: model.errorCode }) === 'cancelled') return true;
      if (!text.startsWith('{') || text.length > TOOL_DETAIL_PREVIEW_MAX_CHARS) return false;
      try { const p = JSON.parse(text); return Number.isInteger(p.exit_code) && ('stdout' in p || 'stderr' in p); } catch (_error) { return false; }
    }

    function bashBody(model) {
      const parsedInput = parseInput(model);
      const domToken = model.domToken || model.callId || 'tool';
      let parsedOutput;
      const serializedOutput = String(model.outputText || '').trim();
      try {
        parsedOutput = serializedOutput.startsWith('{')
          && serializedOutput.length <= TOOL_DETAIL_PREVIEW_MAX_CHARS
          ? JSON.parse(serializedOutput)
          : null;
      } catch (_error) { parsedOutput = null; }
      const metadata = model.metadata || {};
      const command = String(parsedInput && parsedInput.command || '');
      const stdout = String(metadata.stdout ?? parsedOutput?.stdout ?? '');
      const stderr = String(metadata.stderr ?? parsedOutput?.stderr ?? '');
      const exitCode = metadata.exitCode ?? metadata.exit_code ?? parsedOutput?.exit_code ?? parsedOutput?.exitCode;
      const timedOut = Boolean(metadata.timedOut ?? metadata.timed_out ?? parsedOutput?.timed_out ?? parsedOutput?.timedOut);
      const parts = [inputSections(model, ['command'])];
      if (command) {
        parts.push(textSection('Command', command, {
          copyId: `${domToken}-command`,
          className: 'tool-call-input bash-command',
          language: 'shell',
        }));
      }
      if (stdout) parts.push(textSection('Stdout', stdout, { copyId: `${domToken}-stdout`, pretty: true }));
      if (stderr) parts.push(textSection('Stderr', stderr, { copyId: `${domToken}-stderr`, isError: model.isError }));
      if (!stdout && !stderr && model.outputText) {
        parts.push(textSection('Output', model.outputText, {
          copyId: `${domToken}-output`,
          pretty: true,
        }));
      }
      if (exitCode != null || timedOut) {
        const label = exitCode != null ? (timedOut ? jt('chat.toolDetail.exitTimedOut', 'exit {code} (timed out)', { code: Number(exitCode) }) : jt('chat.toolDetail.exitCode', 'exit {code}', { code: Number(exitCode) })) : jt('chat.toolDetail.timedOut', 'timed out');
        const tone = Number(exitCode) === 0 && !timedOut ? 'success' : 'danger';
        parts.push(typeof inventoryBadge === 'function'
          ? inventoryBadge({ tone, size: 'sm', text: label, className: 'bash-exit-badge' })
          : `<span class="inv-badge inv-badge--sm inv-badge--${tone} bash-exit-badge">${escapeHtml(label)}</span>`);
      }
      return parts.join('');
    }

    function genericBody(model) {
      let body = inputSections(model);
      if (model.outputText) {
        // Only JSON-shaped output is code here: write/edit tools answer with prose.
        body += textSection('Output', model.outputText, {
          copyId: `${model.domToken || model.callId || 'tool'}-output`,
          pretty: true,
        });
      }
      return body;
    }

    // `errorDecor` (a failed run): its parsed error section carries the chip and
    // retry, and is marked consumed so the raw payload is not repeated as Error.
    function pythonBody(model, includeGenericOutput, errorDecor) {
      let parsed;
      try { parsed = JSON.parse(String(model.outputText || '')); } catch (_error) { parsed = null; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return includeGenericOutput ? genericBody(model) : inputSections(model);
      }
      const parsedInput = parseInput(model);
      const domToken = model.domToken || model.callId || 'tool';
      const code = String(parsedInput && parsedInput.code || '');
      const parts = [inputSections(model, ['code'])];
      let hasStructuredOutput = false;
      if (code) parts.push(textSection('Input', code, { copyId: `${domToken}-input`, className: 'tool-call-input', language: 'python' }));
      if (parsed.stdout) { parts.push(textSection('Stdout', parsed.stdout, { copyId: `${domToken}-stdout`, pretty: true })); hasStructuredOutput = true; }
      if (parsed.stderr) { parts.push(textSection('Stderr', parsed.stderr, { copyId: `${domToken}-stderr` })); hasStructuredOutput = true; }
      if (parsed.last_expr_repr) { parts.push(textSection('Result', parsed.last_expr_repr, { copyId: `${domToken}-result`, pretty: true })); hasStructuredOutput = true; }
      const outputImages = !renderUntrustedCompact
        ? (toolShellUtils.pythonOutputImages?.(parsed.images, model.trustedAttachmentImages) || { items: [], blocked: 0 })
        : { items: [], blocked: 0 };
      const imageFigures = !renderUntrustedCompact ? (toolShellUtils.renderPythonOutputImages?.(outputImages.items) || '') : '';
      if (imageFigures) {
        parts.push(`<div class="tool-call-section">${sectionCaption('Images', '')}${imageFigures}</div>`);
        hasStructuredOutput = true;
      }
      if (outputImages.blocked > 0) {
        parts.push(`<div class="tool-call-section">${sectionCaption('Images', '')}<div class="tool-call-empty">${escapeHtml(jt('chat.toolDetail.imagesUnavailable', '{count} image output(s) are unavailable.', { count: outputImages.blocked }))}</div></div>`);
        hasStructuredOutput = true;
      }
      if (Array.isArray(parsed.tables) && parsed.tables.length) {
        parts.push(`<div class="tool-call-section">${sectionCaption('Tables', '')}${parsed.tables.map((table) => `<div class="python-table-output">${sanitizeHtmlFragment(table && table.html)}</div>`).join('')}</div>`);
        hasStructuredOutput = true;
      }
      if (parsed.error) {
        parts.push(textSection('Error', parsed.error.traceback || parsed.error.message || '', {
          copyId: `${domToken}-python-error`,
          className: 'tool-call-output tool-call-output-error python-output-error',
          isError: true,
          ...(errorDecor || {}),
        }));
        if (errorDecor) errorDecor.consumed = true;
        hasStructuredOutput = true;
      }
      if (includeGenericOutput && !hasStructuredOutput && model.outputText) {
        parts.push(textSection('Output', model.outputText, {
          copyId: `${domToken}-output`,
          pretty: true,
        }));
      }
      return parts.join('');
    }

    // Shared .file-diff rows; the parent's default open state yields to a
    // choice the user made on the row itself.
    function diffDeps(model) {
      return {
        escapeHtml, fileDiffView, fileDiffBindings, codeHighlight, actionButton: inventoryActionButton,
        input: parseInput(model) || {},
        resolveExpanded(diffId) {
          const override = fileDiffBindings?.getFileDiffExpansionOverride?.(diffId);
          return override === undefined ? model.expandFileDiffsByDefault === true : override === true;
        },
        registerExpanded: true,
      };
    }

    // Input the structured diff already shows; anything else (replace_all) stays as Args.
    const DIFF_COVERED_INPUT_KEYS = ['path', 'file_path', 'old_string', 'new_string', 'content', 'patch', 'edits', 'diff'];

    function diffBody(model) {
      const rows = toolShellUtils.buildFileDiffRowsMarkup?.(model, { ...diffDeps(model), bareSingle: true }) || '';
      const metadata = model.metadata || {};
      const diffs = Array.isArray(metadata.diffs) && metadata.diffs.length ? metadata.diffs : [metadata.diff];
      const covered = diffs.every((diff) => diff && diff.truncated !== true && Array.isArray(diff.hunks) && diff.hunks.length > 0);
      const sourceNote = model.untrustedCompact === true
        ? `<div class="tool-call-output-meta">${escapeHtml(jt('team.turn.toolInputPreview', 'Tool input'))}</div>`
        : '';
      return rows ? `${inputSections(model, covered ? DIFF_COVERED_INPUT_KEYS : undefined)}${sourceNote}<div class="file-diff-list">${rows}</div>` : '';
    }

    // Script tool card (row 34 S5): Changed files follow the output and any error.
    function changedFilesSection(model) {
      const content = toolShellUtils.buildScriptedChangesContent?.(model, diffDeps(model)) || '';
      return content
        ? `<div class="tool-call-section" data-scripted-changes="true">${sectionCaption(jt('chat.toolDetail.changedFiles', 'Changed files'), '')}${content}</div>`
        : '';
    }

    function readBody(model) {
      const parsed = parseInput(model) || {};
      // The result's own "path: …" header names the file when the input does not.
      const headerPath = /^path:\s*(.+)$/m.exec(String(model.outputText || '').split('\n', 1)[0] || '')?.[1] || '';
      const filePath = String(model.path || parsed.path || parsed.file_path || headerPath.trim());
      const languageId = codeHighlight?.getLanguageId?.(filePath) || '';
      let lineRange = '';
      if (parsed.offset != null || parsed.limit != null) {
        const start = parsed.offset != null ? Number(parsed.offset) : 0;
        const count = parsed.limit != null ? Number(parsed.limit) : 0;
        if (Number.isFinite(start) && Number.isFinite(count) && count > 0) lineRange = jt('chat.toolDetail.lineRange', ' (lines {start}-{end})', { start: start, end: start + count });
      }
      const meta = filePath ? `<div class="tool-call-output-meta">${escapeHtml(filePath + lineRange)}</div>` : '';
      const output = model.outputText
        ? textSection('Output', model.outputText, {
            copyId: `${model.domToken || model.callId}-output`,
            language: languageId,
          })
        : '';
      return `${inputSections(model)}${meta}${output}`;
    }

    function monitorBody(model) {
      if (!monitorToolUtils || typeof monitorToolUtils.normalizeMonitorMetadata !== 'function'
        || typeof monitorToolUtils.renderMonitorPanelHtml !== 'function') return '';
      const monitor = monitorToolUtils.normalizeMonitorMetadata(model.metadata && model.metadata.monitor);
      return monitorToolUtils.renderMonitorPanelHtml(monitor, { escapeHtml });
    }

    function buildDetailBodyMarkup(detailModel) {
      const model = detailModel || {};
      const previousCompact = renderUntrustedCompact;
      renderUntrustedCompact = model.untrustedCompact === true;
      try {
      const kind = String(model.toolKind || model.toolName || '');
      const hasStructuredDiff = Boolean(
        model.metadata
        && (model.metadata.diff || (Array.isArray(model.metadata.diffs) && model.metadata.diffs.length))
      );
      const scripted = toolShellUtils.isScriptedChangeTool?.(kind) === true;
      let body;
      if (model.isError) {
        const decor = errorDecorations(model);
        const specializedErrorBody = kind === 'python_execute'
          ? pythonBody(model, false, decor)
          : (scripted ? bashBody(model) : inputSections(model));
        const { consumed, ...errorOptions } = decor;
        body = `${specializedErrorBody}${consumed || (scripted && kind !== 'python_execute' && drawnByCommandBody(model)) ? '' : errorBody(model, errorOptions)}${scripted ? changedFilesSection(model) : ''}`;
      } else if (kind === 'monitor' && model.metadata && model.metadata.monitor) {
        body = monitorBody(model);
      } else if (kind === 'python_execute') {
        body = `${pythonBody(model, true)}${changedFilesSection(model)}`;
      } else if (scripted) {
        body = `${bashBody(model)}${changedFilesSection(model)}`;
      } else if (hasStructuredDiff) {
        body = diffBody(model);
      } else if (kind === 'Read' || kind === 'read_file') {
        body = readBody(model);
      } else {
        // Row 215: a scheduled-check row opens to plain words; anything it cannot read stays generic.
        body = buildScheduleBodyMarkup(model, { escapeHtml }) || genericBody(model);
      }
      if (!String(body || '').trim()) {
        body = '<div class="tool-call-empty">' + escapeHtml(jt('chat.toolDetail.noInputOrOutput', 'No input or output recorded.')) + '</div>';
      }
      return `<div class="tool-detail-body" data-tool-detail-body="true">${body}</div>`;
      } finally {
        renderUntrustedCompact = previousCompact;
      }
    }

    return { buildDetailBodyMarkup };
  }

  function buildDetailBodyMarkup(detailModel) {
    if (!defaultBuilder) {
      const defaultToolCallUtils = (typeof globalThis !== 'undefined' && globalThis.toolCallUtils)
        || (typeof require === 'function' ? require('./tool-call-utils') : {});
      defaultBuilder = createToolDetailBody({ toolCallUtils: defaultToolCallUtils });
    }
    return defaultBuilder.buildDetailBodyMarkup(detailModel);
  }

  function toggleDetailClamp(control) {
    if (!control) return false;
    const section = control.closest && control.closest('[data-tool-detail-section]');
    const target = section && section.querySelector('[data-detail-clamped]');
    if (!target) return false;
    const expanding = control.getAttribute('aria-expanded') !== 'true';
    const copyId = String(control.dataset?.copyId || '').trim();
    if (expanding && target.getAttribute('data-detail-capped') === 'true') {
      const code = target.querySelector('code');
      const full = getFullText(copyId);
      if (full != null && code) {
        code.textContent = full;
        // The preview's token spans are gone with the text; drop the settled
        // marker so the full body is colored again (size guards still apply).
        code.removeAttribute('data-code-highlighted');
        if (code.dataset?.languageId) codeHighlight?.decorateCodeNode?.(code, code.dataset.languageId);
      }
      if (full != null && !code) {
        let parsed = null;
        try { parsed = JSON.parse(full); } catch (_error) { parsed = null; }
        Array.from(target.querySelectorAll('[data-detail-field-key]')).forEach((node) => {
          const key = node.getAttribute('data-detail-field-key');
          if (parsed && Object.prototype.hasOwnProperty.call(parsed, key)) {
            node.textContent = parsed[key] === null ? 'null' : String(parsed[key]);
          }
        });
      }
      target.removeAttribute('data-detail-capped');
    }
    target.setAttribute('data-detail-clamped', expanding ? 'false' : 'true');
    control.setAttribute('aria-expanded', expanding ? 'true' : 'false');
    const label = expanding ? jt('chat.toolDetail.showLess', 'Show less') : String(control.dataset?.collapsedLabel || jt('chat.toolDetail.showMore', 'Show more'));
    control.textContent = label;
    control.setAttribute('aria-label', label);
    control.setAttribute('title', expanding ? jt('chat.toolDetail.collapseOutput', 'Collapse output') : jt('chat.toolDetail.showFullOutput', 'Show full output'));
    return true;
  }

  function copyDetailSection(control) {
    if (!control || typeof control.closest !== 'function') return Promise.resolve(false);
    const section = control.closest('[data-tool-detail-section]');
    const copyId = String(control.dataset?.toolDetailCopy || '').trim();
    const resolved = copyId ? getFullText(copyId) : null;
    const codeEl = section && (section.querySelector('code') || section.querySelector('.tool-kv-grid'));
    const text = resolved != null ? resolved : (codeEl ? String(codeEl.textContent || '') : '');
    if (!text) return Promise.resolve(false);
    const win = control.ownerDocument?.defaultView || (typeof window !== 'undefined' ? window : null);
    const clip = win?.jennyShell?.clipboard || win?.navigator?.clipboard;
    if (!clip || typeof clip.writeText !== 'function') return Promise.resolve(false);
    const orig = control.dataset.origLabel || control.textContent;
    if (!control.dataset.origLabel) control.dataset.origLabel = orig;
    return Promise.resolve().then(() => clip.writeText(text)).then(() => {
      control.textContent = jt('common.copied', 'Copied');
      control.setAttribute('data-copy-status', 'copied');
      if (control.__copyResetTimer) win.clearTimeout(control.__copyResetTimer);
      control.__copyResetTimer = win.setTimeout(() => { control.textContent = control.dataset.origLabel || orig; control.removeAttribute('data-copy-status'); control.__copyResetTimer = null; }, 1500);
      return true;
    }, () => false);
  }

  // ---- Row 215 (owner pick D3 A): a scheduled-check tool row opens to plain words ----
  // `schedule_change` and `schedule_list` answer the model with JSON (ids, a cadence object, ISO times). The
  // row shows the same facts in the Daybook's own words (the agenda module's label helpers): the name, when
  // it runs, the next runs, what it asks Jenny. Only an ok result is drawn; otherwise '' (the generic body).
  const SCHEDULE_TOOLS = new Set(['schedule_change', 'schedule_list']);
  const SCHEDULE_MAX_ROWS = 50;
  const SCHEDULE_MAX_TEXT = 2000;

  function scheduleAgenda() {
    return globalThis.rendererDashboardCalendarAgenda
      || (typeof require === 'function' ? require('../features/renderer-dashboard-calendar-agenda') : null);
  }

  const isScheduleRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  const scheduleText = (value) => (typeof value === 'string' ? value.slice(0, SCHEDULE_MAX_TEXT) : '');

  // The tool's cadence object, in the Daybook reminder's field names.
  function toReminderShape(cadence) {
    if (!isScheduleRecord(cadence)) return null;
    if (cadence.type === 'interval_minutes') return { scheduleType: 'interval_minutes', intervalMinutes: Number(cadence.interval_minutes) };
    if (cadence.type === 'once_at') return { scheduleType: 'once_at', onceAt: scheduleText(cadence.once_at) };
    if (cadence.type === 'daily_at') {
      return { scheduleType: 'daily_at', dailyAt: scheduleText(cadence.daily_at), weekdays: Array.isArray(cadence.weekdays) ? cadence.weekdays.filter(Number.isInteger) : [] };
    }
    return null;
  }

  function cadenceWords(item, labels) {
    const shape = toReminderShape(item.cadence);
    return (shape && labels.checkCadenceLabel(shape)) || scheduleText(item.cadence_text);
  }

  function runTimes(fires) {
    return (Array.isArray(fires) ? fires : []).map((value) => new Date(scheduleText(value))).filter((at) => Number.isFinite(at.getTime()));
  }

  // "Weekdays · 8 AM · next tomorrow 8 AM", "... · off", "... · done": the Daybook's own next-run words.
  function statusLine(item, labels, now) {
    const next = labels.checkNextLabel({ enabled: item.enabled !== false, nextAt: runTimes(item.next_fires)[0] || null }, now);
    return [cadenceWords(item, labels), next].filter(Boolean).join(' · ');
  }

  function scheduleSection(caption, rows, escapeHtml) {
    const grid = rows.length
      ? '<div class="tool-kv-grid tool-schedule-grid">' + rows.map(([label, value]) => '<div class="tool-kv-row">'
        + `<div class="tool-kv-label">${escapeHtml(label)}</div><div class="tool-kv-value">${escapeHtml(value)}</div></div>`).join('') + '</div>'
      : `<div class="tool-call-empty">${escapeHtml(jt('chat.toolDetail.scheduleNone', 'No scheduled checks.'))}</div>`;
    return '<div class="tool-call-section" data-tool-detail-section="true"><div class="tool-call-section-caption">'
      + `<div class="tool-call-section-kicker">${escapeHtml(caption)}</div></div>${grid}</div>`;
  }

  function changeBody(result, labels, now, escapeHtml) {
    const check = isScheduleRecord(result.check) ? result.check : null;
    if (!check) return '';
    const rows = [
      [jt('chat.toolDetail.scheduleName', 'Name'), scheduleText(check.label)],
      [jt('chat.toolDetail.scheduleRuns', 'Runs'), [cadenceWords(check, labels), check.enabled === false ? jt('dashboard.calendar.agenda.checkOff', 'off') : ''].filter(Boolean).join(' · ')],
      [jt('chat.toolDetail.scheduleNext', 'Next'), runTimes(result.next_fires).map((at) => labels.checkWhenLabel(at, now)).join(', ')],
      [jt('chat.toolDetail.scheduleAsks', 'Asks Jenny'), scheduleText(check.instruction)],
    ].filter(([, value]) => value);
    return rows.length ? scheduleSection(jt('chat.toolDetail.scheduleCheck', 'Check'), rows, escapeHtml) : '';
  }

  function listBody(result, labels, now, escapeHtml) {
    if (!Array.isArray(result.checks)) return '';
    const lines = (items) => items.filter(isScheduleRecord).slice(0, SCHEDULE_MAX_ROWS).map((item) => [scheduleText(item.label), statusLine(item, labels, now)]);
    let body = scheduleSection(jt('chat.toolDetail.scheduleChecks', 'Checks'), lines(result.checks), escapeHtml);
    if (Array.isArray(result.reminders) && result.reminders.length) {
      body += scheduleSection(jt('chat.toolDetail.scheduleReminders', 'Reminders'), lines(result.reminders), escapeHtml);
    }
    return body;
  }

  /** Plain-words body for an ok scheduled-check result, or '' (the caller then draws the generic body). */
  function buildScheduleBodyMarkup(model, deps) {
    const toolName = String(model && model.toolName || '');
    if (!SCHEDULE_TOOLS.has(toolName) || model.isError || typeof deps?.escapeHtml !== 'function') return '';
    const labels = scheduleAgenda();
    if (!['checkCadenceLabel', 'checkNextLabel', 'checkWhenLabel'].every((name) => typeof labels?.[name] === 'function')) return '';
    const now = deps.now instanceof Date ? deps.now : new Date();
    try { // Tool output is untrusted: malformed JSON, or a value the Daybook labels cannot read, falls back to generic.
      const result = JSON.parse(String(model.outputText || ''));
      if (!isScheduleRecord(result) || result.ok !== true) return '';
      return toolName === 'schedule_change' ? changeBody(result, labels, now, deps.escapeHtml) : listBody(result, labels, now, deps.escapeHtml);
    } catch (_error) {
      return '';
    }
  }

  return {
    TOOL_DETAIL_PREVIEW_MAX_CHARS, sanitizeConfig, buildScheduleBodyMarkup, createToolDetailBody,
    buildDetailBodyMarkup, registerFullText, getFullText, toggleDetailClamp, copyDetailSection,
  };
});
