(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTurnRowToolRenderUtils = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  // Row 252: the tools whose outside-the-project refusal offers Manage file access.
  const FILE_ACCESS_READ_TOOLS = new Set(['read_file', 'list_dir', 'glob_files', 'grep_search']);
  const fallbackEscapeHtml = (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  // Split out of this module; index.html loads each just before it.
  const mermaidFallback = (typeof globalThis !== 'undefined' && globalThis.rendererTurnRowMermaidFallback)
    || (typeof require === 'function' ? require('./renderer-turn-row-mermaid-fallback') : null);
  const approvalGapMarkup = (typeof globalThis !== 'undefined' && globalThis.rendererTurnRowApprovalGapMarkup)
    || (typeof require === 'function' ? require('./renderer-turn-row-approval-gap-markup') : null);
  const toolRowExpansionState = (typeof globalThis !== 'undefined' && globalThis.rendererToolRowExpansionState)
    || (typeof require === 'function' ? require('./renderer-tool-row-expansion-state') : null);
  // Resolved per render: index.html loads the receipts module after this one.
  const approvalReceipts = () => (typeof globalThis !== 'undefined' && globalThis.rendererApprovalReceipts)
    || (typeof require === 'function' ? require('./renderer-approval-receipts') : null);

  function fallbackNormalizeId(value) {
    return String(value || '').trim();
  }

  function fallbackFormatDurationMs() {
    return '';
  }

  // Resolved per call: tests install a global after this module loads; in the
  // app tool-call-utils is always loaded first (index.html order).
  function sharedToolCallUtils() {
    return (typeof globalThis !== 'undefined' && globalThis.toolCallUtils) || require('./tool-call-utils');
  }

  const toolDetailBody = (typeof globalThis !== 'undefined' && globalThis.rendererToolDetailBody)
    || (typeof require === 'function' ? require('./renderer-tool-detail-body') : null);
  const calendarChatBlock = (typeof globalThis !== 'undefined' && globalThis.rendererCalendarChatBlock)
    || (typeof require === 'function' ? require('./renderer-calendar-chat-block') : null);
  // Resolved per render: index.html loads the notes entry after this module.
  const projectNotesEntry = () => (typeof globalThis !== 'undefined' && globalThis.rendererProjectNotesEntry)
    || (typeof require === 'function' ? require('../features/renderer-project-notes-entry') : null);
  const memoryChatEntry = () => (typeof globalThis !== 'undefined' && globalThis.rendererMemoryChatEntry)
    || (typeof require === 'function' ? require('../features/renderer-memory-chat-entry') : null);
  const reviewFindingsModule = () => (typeof globalThis !== 'undefined' && globalThis.rendererReviewFindings)
    || (typeof require === 'function' ? require('./renderer-review-findings') : null);
  const messageStrip = () => (typeof globalThis !== 'undefined' && globalThis.rendererComposerMessageStrip)
    || (typeof require === 'function' ? require('./renderer-composer-message-strip') : null);
  const testSummary = () => (typeof globalThis !== 'undefined' && globalThis.rendererToolTestSummary)
    || (typeof require === 'function' ? require('./renderer-tool-test-summary') : null);

  function getToolStatusSeverity(status) {
    return sharedToolCallUtils().getToolStatusSeverity(status);
  }

  const OUTCOME_SEVERITY = Object.freeze({
    failure: 'danger',
    interrupted: 'caution',
    stopped: 'calm',
  });

  // Row 249: the header model, call/result pairing and the CMP-LOOP-0016 retried-slip rule live in tool-call-status.js toolRowHeaderModel.
  const headerModel = (typeof globalThis !== 'undefined' && globalThis.toolRowHeaderModel)
    || (typeof require === 'function' ? require('./tool-call-status').toolRowHeaderModel : null);

  // Classify an errored tool result into one of three outcomes from its
  // error_code + status, so denied/cancelled don't read as crashes.
  function classifyToolResultOutcome(payload) {
    return sharedToolCallUtils().classifyToolResultOutcome(payload);
  }

  // User expand/collapse overrides and lazy detail contexts, module-scoped so
  // they survive the streaming pipeline's per-delta full re-renders.
  const {
    registerToolDetailContext,
    materializeToolRowDetails, forgetToolRowDetails,
    setToolRowExpansion,
    getToolRowExpansion,
    hasToolRowExpansionOverrides,
    getToolRowExpansionResetEpoch,
    clearToolRowExpansionOverrides,
    clearToolRowExpansionOverridesForSession,
  } = toolRowExpansionState.createToolRowExpansionState();

  function createTurnRowToolRenderUtils(deps) {
    const settings = deps || {};
    const toolCallUtils = sharedToolCallUtils();
    const resolveProjectedRowCallId = toolCallUtils.resolveProjectedRowCallId;
    const escapeHtml = typeof settings.escapeHtml === 'function'
      ? settings.escapeHtml
      : fallbackEscapeHtml;
    const detailBodyBuilder = toolDetailBody && typeof toolDetailBody.createToolDetailBody === 'function'
      ? toolDetailBody.createToolDetailBody({
          escapeHtml,
          sanitizeHtmlFragment: settings.sanitizeHtmlFragment,
          toolCallUtils,
        })
      : null;
    const normalizeId = typeof settings.normalizeId === 'function'
      ? settings.normalizeId
      : fallbackNormalizeId;
    const formatDurationMs = typeof settings.formatDurationMs === 'function'
      ? settings.formatDurationMs
      : fallbackFormatDurationMs;
    const renderArtifactTeaser = typeof settings.renderArtifactTeaser === 'function'
      ? settings.renderArtifactTeaser
      : function noopRenderArtifactTeaser() { return ''; };
    const buildToolMarkerBannerMarkup = typeof settings.buildToolMarkerBannerMarkup === 'function'
      ? settings.buildToolMarkerBannerMarkup
      : function noopBuildToolMarkerBannerMarkup() { return ''; };
    const renderApprovalBlock = typeof settings.renderApprovalBlock === 'function'
      ? settings.renderApprovalBlock
      : null;
    // Injectable clock for the running row's seed elapsed label (tests pass a
    // fixed now; production uses wall clock — the same anchor family as the
    // reducer's running_started_at_ms stamp).
    const getNow = typeof settings.getNow === 'function'
      ? settings.getNow
      : function defaultGetNow() { return Date.now(); };
    const isUntrustedCompact = (renderOptions) => renderOptions?.mode === 'untrusted-compact' || settings.mode === 'untrusted-compact';
    const shouldSkipLazyDetails = (renderOptions) => renderOptions?.skipLazyDetailRegistration === true || settings.skipLazyDetailRegistration === true;
    const { buildMermaidFallbackBlockMarkup } = mermaidFallback.createMermaidFallbackRenderer({ escapeHtml, normalizeId });
    const { buildApprovalGapMarkup, readApprovalCardState } = approvalGapMarkup.createApprovalGapMarkup({
      settings, toolCallUtils, normalizeId, escapeHtml, renderApprovalBlock, resolveProjectedRowCallId,
    });

    // Row 192 D2 A: an answered approval says its answer on the step's own row
    // ("✓ Allowed once"); its approval row stays in place and renders empty.
    // Plan approvals keep their plan card's record. '' when nothing was answered.
    function buildApprovalNoteMarkup(toolCallId, renderOptions) {
      if (!toolCallId) return '';
      const isGap = (entry) => entry && entry.kind === 'approval_gap' && resolveProjectedRowCallId(entry) === toolCallId;
      const gap = [renderOptions.siblingRows, renderOptions.turnRows]
        .reduce((found, rows) => found || (Array.isArray(rows) ? rows.find(isGap) : null), null);
      const payload = gap && gap.payload && typeof gap.payload === 'object' ? gap.payload : {};
      if (payload.state !== 'resolved' || normalizeId(payload.approval_variant) === 'plan') return '';
      const receipts = approvalReceipts();
      return typeof receipts?.renderApprovalNote === 'function'
        ? receipts.renderApprovalNote({ decision: payload.decision, approvalScope: payload.approval_scope }, escapeHtml) : '';
    }

    // W1-4: the summary's path as an open-in-IDE chip (normalized path, original text). A summary
    // without the literal path stays unchipped; the row's data-chat-path menu covers it.
    // The words and the path come apart in tool-call-status.js toolRowHeaderModel `summaryPartsOf` (Team's step lines share it).
    function buildSummaryParts(model, chipPath, summaryOpts) {
      const parts = headerModel.summaryPartsOf(model);
      const path = parts.path;
      const pathTarget = model.pathTarget;
      const kindAttr = pathTarget && pathTarget.kind ? ` data-chat-path-kind="${escapeHtml(pathTarget.kind)}"` : '';
      const untrustedCompact = Boolean(summaryOpts && summaryOpts.untrustedCompact);
      const allowPathChips = Boolean(summaryOpts && summaryOpts.allowPathChips);
      const chipMarkup = untrustedCompact
        ? (allowPathChips
          ? `<span class="tool-path-chip" data-chat-path-open="${escapeHtml(chipPath)}"${kindAttr}>${escapeHtml(path)}</span>`
          : `<span class="tool-path-text">${escapeHtml(path)}</span>`)
        : `<span class="tool-path-chip"${path.length < 7 ? ' data-path-short' : ''} role="link" tabindex="0" data-chat-path-open="${escapeHtml(chipPath)}"${kindAttr} title="${escapeHtml(jt('chat.toolRow.openInWorkspace', 'Open {path} in Workspace', { path: chipPath }))}">${escapeHtml(path)}</span>`;
      // Glob/grep summaries name the pattern, not the directory: the chip is added beside them.
      return { ...parts, pathMarkup: path && chipPath ? chipMarkup : '' };
    }

    // The row's "Review changes" target through the change ledger; null when
    // the ledger is not loaded or the call changed nothing reviewable.
    function resolveReviewableChange(toolCall, turnId) {
      const ledger = (typeof globalThis !== 'undefined' && globalThis.rendererJennyChangeLedger)
        || (typeof require === 'function' ? require('./renderer-jenny-change-ledger') : null);
      return ledger && typeof ledger.resolveReviewableChange === 'function'
        ? ledger.resolveReviewableChange(toolCall, { turnId }) : null;
    }

    // Generated images render as the inline figure (open / save / copy /
    // reveal) the classic tool shell shows; settled rows take this minimal
    // path, so without it an image never shows in the timeline (GIP-1).
    // Other artifacts keep their teaser card. Resolved per call: the card
    // utils may load after this module.
    function resolveArtifactCardUtils() {
      if (settings.artifactCardUtils && typeof settings.artifactCardUtils.renderArtifactCards === 'function') {
        return settings.artifactCardUtils;
      }
      if (typeof globalThis !== 'undefined' && globalThis.rendererArtifactCardUtils) {
        return globalThis.rendererArtifactCardUtils;
      }
      if (typeof require === 'function') {
        try { return require('./renderer-artifact-card-utils'); } catch (_error) { /* not available */ }
      }
      return null;
    }

    // { figures, open }: images as their inline figures, under the header; every other artifact
    // as an Open button on the step's own line (its header cluster), so the step stays one line.
    function buildResultArtifactsMarkup(artifacts, callId, figureOptions) {
      const list = Array.isArray(artifacts) ? artifacts : [];
      const isImage = (artifact) => String(artifact?.artifact_kind || '').trim().toLowerCase() === 'image';
      const images = list.filter(isImage);
      const cardUtils = images.length ? resolveArtifactCardUtils() : null;
      const figuresMarkup = cardUtils && typeof cardUtils.renderArtifactCards === 'function'
        ? cardUtils.renderArtifactCards(images, callId, figureOptions)
        : '';
      // Only an artifact with an id draws an Open, so only those count toward naming each one.
      const teasers = (figuresMarkup ? list.filter((artifact) => !isImage(artifact)) : list)
        .filter((artifact) => String(artifact?.artifact_id || '').trim());
      return {
        figures: figuresMarkup,
        open: teasers.map((artifact) => renderArtifactTeaser(artifact, { placement: 'header', count: teasers.length })).join(''),
      };
    }

    // One tool call = one minimal single-row header sharing the block family's
    // status dot, name, summary, status, duration, and disclosure anatomy. Its
    // flat detail body stays collapsed while compact artifact
    // teasers remain available beside it
    // (inert) until the user expands it or the status demands attention
    // (the canonical tool-call-utils rule). When the row list pairs this call row
    // with its tool_result row (options.pairedToolResultRow, same
    // tool_call_id), the status badge flips to the terminal state in place.
    // The mermaid_generate result diagram renders OUTSIDE the collapsed body
    // only in the fallback case — see buildMermaidFallbackBlockMarkup.
    function buildToolCallRowMarkup(row, messages, options) {
      const renderOptions = options || {};
      const payload = row && row.payload && typeof row.payload === 'object' ? row.payload : {};
      const toolCallId = resolveProjectedRowCallId(row);
      const rowKey = toolCallUtils && typeof toolCallUtils.buildToolRowKey === 'function'
        ? toolCallUtils.buildToolRowKey({
            sessionId: renderOptions.sessionId,
            turnId: row && row.turn_id,
            rowId: row && row.row_id,
            messageId: row && row.primary_message_id,
            callId: toolCallId,
          })
        : (normalizeId(row && row.row_id) || toolCallId);
      const domToken = toolCallUtils && typeof toolCallUtils.buildToolRowDomToken === 'function'
        ? toolCallUtils.buildToolRowDomToken(rowKey)
        : encodeURIComponent(rowKey || toolCallId || 'unknown');
      // Row 249: the header's facts are one pure model, shared with Team Project Chat's step lines.
      const model = headerModel.resolveToolCallHeaderModel(row, messages, renderOptions, { toolCallUtils, normalizeId, formatDurationMs, getNow, readApprovalCardState });
      if (!model) return '';
      const { status, statusKey, shownStatus, resultPayload, toolName, summaryInput, primaryPath, pathTarget } = model;
      const resultBodyIsError = model.isError;
      const untrustedCompact = isUntrustedCompact(renderOptions);
      const allowPathChips = renderOptions.allowPathChips === true || settings.allowPathChips === true;
      // W1-4 clickable paths: file-target tools stamp their path on the row
      // (context-menu hook) and render the path portion of the summary as a
      // chip that dispatches ide:open-file-at-line (renderer-chat-path-open).
      const chipPath = primaryPath.replace(/\\/g, '/');
      // data-chat-path-kind="dir" is the interface with renderer-chat-path-open (omitted when the kind is unknown).
      const chatPathAttr = !untrustedCompact && chipPath ? ` data-chat-path="${escapeHtml(chipPath)}"${pathTarget.kind ? ` data-chat-path-kind="${escapeHtml(pathTarget.kind)}"` : ''}` : '';
      const summaryParts = buildSummaryParts(model, chipPath, { untrustedCompact, allowPathChips });
      const markerBannerMarkup = resultPayload ? buildToolMarkerBannerMarkup(resultPayload) : '';
      const statusAutoExpand = toolCallUtils && typeof toolCallUtils.shouldAutoExpandToolDetails === 'function'
        ? toolCallUtils.shouldAutoExpandToolDetails(statusKey, { transcriptView: renderOptions.transcriptView })
        : false;
      const userOverride = getToolRowExpansion(rowKey);
      const expanded = userOverride === undefined ? statusAutoExpand : userOverride === true;
      const detailsMaterialized = expanded || renderOptions.forceMaterializeToolDetails === true;
      // The component preservation registry keys a row's expansion state by
      // this view: a view switch renders new defaults that must not be
      // overwritten by the old row's state when the morph restores it.
      const transcriptViewAttr = renderOptions.transcriptView
        ? ` data-transcript-view="${escapeHtml(String(renderOptions.transcriptView))}"` : '';
      const bodyId = `${domToken}-body`;
      const ariaBusy = status === 'running' ? ' aria-busy="true"' : '';
      const hasResultAttr = resultPayload ? ' data-has-result="true"' : '';
      const severity = getToolStatusSeverity(shownStatus);
      const severityAttr = severity ? ` data-tool-severity="${severity}"` : '';
      const inputPresent = Object.prototype.hasOwnProperty.call(payload, 'input')
        || Object.prototype.hasOwnProperty.call(payload, 'input_json');
      const structuredInputUsable = payload.input && typeof payload.input === 'object'
        && !Array.isArray(payload.input) && Object.keys(payload.input).length > 0;
      let inputJsonUsable = false;
      if (!structuredInputUsable && typeof payload.input_json === 'string' && payload.input_json.trim()) {
        try {
          const parsedInputJson = JSON.parse(payload.input_json);
          inputJsonUsable = parsedInputJson && typeof parsedInputJson === 'object'
            && !Array.isArray(parsedInputJson) && Object.keys(parsedInputJson).length > 0;
        } catch (_error) { inputJsonUsable = false; }
      }
      const detailModel = {
        toolName,
        toolKind: model.toolKind,
        status,
        callId: toolCallId,
        isError: resultBodyIsError,
        input: payload.input && typeof payload.input === 'object' && !Array.isArray(payload.input)
          ? payload.input
          : null,
        inputJson: String(payload.input_json || ''),
        inputExpected: inputPresent,
        inputRecorded: structuredInputUsable || inputJsonUsable,
        outputText: model.outputText,
        metadata: model.metadata, // the stored result's metadata, refined by the projected row's
        errorCode: model.errorCode,
        /* row.turn_id IS the stream id (projector derivation) — it makes the
         * error-code chip a deep link into the Logs Activity view. */
        streamId: String((row && row.turn_id) || ''),
        resultSummary: model.resultSummary,
        domToken,
        expandFileDiffsByDefault: userOverride === true,
        artifacts: resultPayload && Array.isArray(resultPayload.generated_artifacts)
          ? resultPayload.generated_artifacts
          : [],
        trustedAttachmentImages: !untrustedCompact && toolCallUtils
          && typeof toolCallUtils.getTrustedToolResultImages === 'function'
          ? toolCallUtils.getTrustedToolResultImages(resultPayload)
          : [],
        retryMessageId: renderOptions.retryMessageId,
        sessionId: String(renderOptions.sessionId || ''),
        untrustedCompact,
      };
      if (!detailsMaterialized && !shouldSkipLazyDetails(renderOptions)) {
        registerToolDetailContext(rowKey, detailBodyBuilder, detailModel);
      }
      const detailBodyMarkup = detailsMaterialized && detailBodyBuilder
        ? detailBodyBuilder.buildDetailBodyMarkup(detailModel)
        : '';
      const mermaidFallbackMarkup = resultPayload
        ? buildMermaidFallbackBlockMarkup(resultPayload, domToken, untrustedCompact ? { ...renderOptions, untrustedCompact: true } : renderOptions)
        : '';
      const resultArtifacts = !untrustedCompact && resultPayload
        ? buildResultArtifactsMarkup(resultPayload.generated_artifacts, toolCallId, {
          seed: detailModel.metadata?.provenance?.seed,
          prompt: detailModel.metadata?.provenance?.image_prompt,
          negativePrompt: detailModel.metadata?.provenance?.image_negative_prompt,
          promptSource: detailModel.metadata?.provenance?.prompt_source,
          sessionId: detailModel.sessionId,
        })
        : { figures: '', open: '' };
      const artifactFiguresMarkup = resultArtifacts.figures;
      const calendarBlockMarkup = !untrustedCompact && resultPayload && calendarChatBlock
        && typeof calendarChatBlock.buildHomeResultBlockMarkup === 'function'
        ? calendarChatBlock.buildHomeResultBlockMarkup(resultPayload.metadata, {
          escapeHtml,
          // Resolved per render: the bindings module owns the live-journal set.
          hasLiveJournalEntry: globalThis.rendererCalendarChatBindings?.hasLiveJournalEntry,
          isUndoneJournalEntry: globalThis.rendererCalendarChatBindings?.isUndoneJournalEntry,
          isExpanded: globalThis.rendererCalendarChatBindings?.isCalendarBlockExpanded,
        }) : '';
      const notesBlockMarkup = untrustedCompact || !resultPayload ? ''
        : detailModel.metadata.result_kind === 'project_notes'
          ? projectNotesEntry()?.buildProjectNotesResultBlockMarkup?.(detailModel.metadata, { escapeHtml }) || ''
          : detailModel.metadata.result_kind === 'memory' // the memory chip shares the notes row slot
            ? memoryChatEntry()?.buildMemoryResultBlockMarkup?.(detailModel.metadata, { escapeHtml, sessionId: detailModel.sessionId }) || ''
            // Option C: a sent message's receipt lives on its own row (the strip paints it live); a terminal_run result links to the chat's Terminal panel (row 178).
            : detailModel.metadata.result_kind === 'session_message'
              ? messageStrip()?.conversationReceiptMarkup?.(detailModel.metadata, { escapeHtml }) || '' : globalThis.rendererApprovalBlockCards?.terminalRunResultLinkMarkup?.(detailModel) || '';
      // Row 64: a report_findings result renders its findings list beside the header.
      const reviewFindings = !untrustedCompact && resultPayload && !resultBodyIsError && normalizeId(toolName) === 'report_findings' ? reviewFindingsModule() : null;
      const reviewFindingsMarkup = reviewFindings
        ? reviewFindings.buildReviewFindingsBlockMarkup(reviewFindings.parseReviewFindings(detailModel.outputText), {
          escapeHtml, toolCallId, sessionId: detailModel.sessionId, domToken,
        }) : '';
      const { displayToolName, isRunning } = model;
      // F30: a running image render shows its developing figure (with Stop)
      // beside the header, outside the inert body; the result render replaces
      // it with the real figure.
      const pendingImageFigureMarkup = !untrustedCompact && isRunning && !resultPayload && normalizeId(toolName) === 'image_generate'
        ? (resolveArtifactCardUtils()?.renderImagePendingFigure?.(toolCallId, summaryInput) || '')
        : '';
      // Row 96: a finished test command keeps its record (skipped, folded grid, failures) beside the header; its Files toggle rides in the header cluster.
      const testSummaryMod = !untrustedCompact && resultPayload ? testSummary() : null;
      const testSummaryMarkup = testSummaryMod?.renderFinished?.(toolName, detailModel.metadata) || '';
      const testGridLinkMarkup = testSummaryMod?.headerGridLink?.(toolName, detailModel.metadata) || '';
      // A settled non-specialized row (a suggestion, a script, a move) renders
      // here, not in the tool shell, so it carries its own review affordance.
      const reviewTurnId = normalizeId(row && row.turn_id);
      const approvalNoteMarkup = buildApprovalNoteMarkup(toolCallId, renderOptions);
      const reviewableChange = untrustedCompact ? null
        : (normalizeId(toolName) === 'propose_change'
          ? (resultPayload && !resultBodyIsError && detailModel.metadata.suggested_change && reviewTurnId && toolCallId
            ? { scope: 'suggested', turnId: reviewTurnId, toolCallId } : null)
          : resolveReviewableChange({ toolCallId, toolName, state: status, resultIsError: resultBodyIsError,
            resultMetadata: detailModel.metadata, input: summaryInput }, reviewTurnId));
      const isComputerRow = normalizeId(toolName) === 'computer';
      const headerInner = toolCallUtils.buildToolHeaderInner(headerModel.headerInnerFields(model, { reviewableChange }), {
        escapeHtml,
        // The cluster's leading slot: review affordance, artifact Open, test Files toggle, then approval note.
        renderReviewChangesAffordance(change) {
          const affordance = globalThis.rendererCodeReviewAffordance
            || (typeof require === 'function' ? require('./renderer-code-review-affordance') : null);
          return (change && affordance?.renderReviewChangesAffordance?.(change, { escapeHtml }) || '') + resultArtifacts.open + testGridLinkMarkup + approvalNoteMarkup;
        },
        // Live per-tool elapsed: the duration slot becomes an elapsed node the transcript clock ticks in place
        // (renderer-turn-elapsed-clock scans [data-turn-elapsed]); patchStatus strips it when the call settles.
        ...headerModel.headerInnerHelpers(model, escapeHtml),
        // An empty summary is the header's dedupe (it equalled the tool name). Once the path is in its chip, the
        // name's verb drops ("Read a.rs lines 1-9": "lines 1-9"); an empty span stays as the live patcher's target.
        renderSummary: function renderSummary(summary) {
          return summary ? `<span class="tool-call-summary tool-call-row-summary">${escapeHtml(summaryParts.words)}</span>` : '';
        },
      });
      // CMP-TOOL-0047 (PDF reading add-on missing): one quiet link, a sibling of
      // the header so it stays visible on the collapsed row. The transcript's
      // data-inv-error-action delegate opens Settings > Tools at the add-on.
      const pdfAddonLinkMarkup = !untrustedCompact && resultBodyIsError && detailModel.errorCode === 'CMP-TOOL-0047'
        ? `<div class="tool-call-row-action"><span class="tool-call-row-link" role="link" tabindex="0" data-inv-error-action="open_pdf_addon_settings">${escapeHtml(jt('chat.toolRow.setUpPdfReading', 'Set up PDF reading'))}</span></div>`
        : '';
      // Row 252: a read, listing or search outside the project's folder that no file access rule
      // allows. The link opens Settings with nothing filled in.
      const fileAccessLinkMarkup = !untrustedCompact && resultBodyIsError && FILE_ACCESS_READ_TOOLS.has(toolName)
        && detailModel.errorCode === 'CMP-TOOL-0054'
        ? `<div class="tool-call-row-action"><span class="tool-call-row-link" role="link" tabindex="0" data-inv-error-action="open_file_access_settings">${escapeHtml(jt('chat.toolRow.manageFileAccess', 'Manage file access'))}</span></div>`
        : '';
      // TR-008: the turn's first per-chat budget block (the sidecar flags one
      // per turn) offers the existing start_new_session recovery action.
      const sessionBudgetLinkMarkup = !untrustedCompact && resultBodyIsError
        && detailModel.metadata.session_budget_notice === true
        && typeof toolCallUtils?.isSessionToolBudgetBlock === 'function'
        && toolCallUtils.isSessionToolBudgetBlock(detailModel)
        ? `<div class="tool-call-row-action"><span class="tool-call-row-link" role="link" tabindex="0" data-inv-error-action="start_new_session">${escapeHtml(jt('chat.errorRecovery.startNewSession', 'Start new session'))}</span></div>`
        : '';
      // A row that shows content beside its header (banner, action link, chip,
      // calendar block, diagram, artifact or its Open) never folds into an Answers tool run
      // or under the steps heading (row 192), so the stamp rides in every view.
      const runFoldableAttr = [markerBannerMarkup, pdfAddonLinkMarkup, fileAccessLinkMarkup, sessionBudgetLinkMarkup,
        calendarBlockMarkup, notesBlockMarkup, reviewFindingsMarkup, mermaidFallbackMarkup, artifactFiguresMarkup, resultArtifacts.open, pendingImageFigureMarkup, testSummaryMarkup].some((part) => String(part || '').trim())
        ? ' data-run-foldable="false"' : '';
      return `
        ${markerBannerMarkup}
        <div class="${model.rowClassName}" data-tool-call-id="${escapeHtml(toolCallId)}"${isComputerRow ? ' data-tool-name="computer"' : ''} data-tool-row-key="${escapeHtml(rowKey)}" data-tool-status="${escapeHtml(shownStatus)}" data-is-error="${resultBodyIsError ? 'true' : 'false'}"${severityAttr}${chatPathAttr}${transcriptViewAttr}${runFoldableAttr} data-expanded="${expanded ? 'true' : 'false'}" data-tool-details-materialized="${detailsMaterialized ? 'true' : 'false'}"${ariaBusy}${hasResultAttr}>
          <div class="tool-call-row-header">
          <div
            class="tool-call-row-toggle"
            role="button"
            tabindex="0"
            data-tool-row-toggle="true"
            data-tool-call-id="${escapeHtml(toolCallId)}"
            data-tool-row-key="${escapeHtml(rowKey)}"
            aria-expanded="${expanded ? 'true' : 'false'}"
            aria-controls="${escapeHtml(bodyId)}"
          >
            ${headerInner}
          </div>
          ${summaryParts.pathMarkup}
          </div>
          ${pdfAddonLinkMarkup}${fileAccessLinkMarkup}${sessionBudgetLinkMarkup}${calendarBlockMarkup}${notesBlockMarkup}${reviewFindingsMarkup}
          ${mermaidFallbackMarkup}
          ${artifactFiguresMarkup}${pendingImageFigureMarkup}${testSummaryMarkup}
          <div class="tool-call-row-body" id="${escapeHtml(bodyId)}"${expanded ? '' : ' inert'}>
            ${detailBodyMarkup}
          </div>
        </div>
      `;
    }

    // Standalone result row — only reached for ORPHAN results (no tool_call
    // row with the same call id in the bucket). Paired results render inside
    // the call card via buildToolCallRowMarkup(options.pairedToolResultRow).
    function buildToolResultRowMarkup(row, _messages, options) {
      const payload = row && row.payload && typeof row.payload === 'object' ? row.payload : {};
      const toolCallId = resolveProjectedRowCallId(row);
      if (toolCallUtils?.hasPlanDocumentForTool(payload.tool_name, toolCallId, _messages)) return '';
      const durationLabel = formatDurationMs(payload.duration_ms);
      const isError = payload.is_error === true || payload.result_is_error === true;
      const resultOutcome = isError ? classifyToolResultOutcome(payload) : '';
      const resultSeverity = resultOutcome ? (OUTCOME_SEVERITY[resultOutcome] || '') : '';
      const severityAttr = resultSeverity ? ` data-tool-severity="${resultSeverity}"` : '';
      const resultIconLabel = isError
        ? (resultOutcome === 'stopped' ? 'OFF' : resultOutcome === 'interrupted' ? 'END' : 'ERR')
        : 'OK';
      const markerBannerMarkup = buildToolMarkerBannerMarkup(payload);
      const rowKey = toolCallUtils && typeof toolCallUtils.buildToolRowKey === 'function'
        ? toolCallUtils.buildToolRowKey({
            sessionId: options && options.sessionId,
            turnId: row && row.turn_id,
            rowId: row && row.row_id,
            messageId: row && row.primary_message_id,
            callId: toolCallId,
          })
        : (normalizeId(row && row.row_id) || toolCallId);
      const domToken = toolCallUtils && typeof toolCallUtils.buildToolRowDomToken === 'function'
        ? toolCallUtils.buildToolRowDomToken(rowKey)
        : encodeURIComponent(rowKey || toolCallId || 'unknown');
      const untrustedCompact = isUntrustedCompact(options);
      const detailModel = {
        toolName: String(payload.tool_name || 'Result'),
        toolKind: toolCallUtils && typeof toolCallUtils.normalizeToolKind === 'function'
          ? toolCallUtils.normalizeToolKind(payload.tool_name)
          : String(payload.tool_name || ''),
        status: isError ? 'errored' : 'completed',
        callId: toolCallId,
        isError,
        input: null,
        inputJson: '',
        inputExpected: false,
        inputRecorded: false,
        outputText: String(payload.output_text || ''),
        metadata: payload.metadata && typeof payload.metadata === 'object' && !Array.isArray(payload.metadata)
          ? payload.metadata
          : {},
        errorCode: String(payload.error_code || ''),
        streamId: String((row && row.turn_id) || ''),
        resultSummary: String(payload.result_summary || payload.summary || ''),
        domToken,
        artifacts: Array.isArray(payload.generated_artifacts) ? payload.generated_artifacts : [],
        trustedAttachmentImages: !untrustedCompact && toolCallUtils
          && typeof toolCallUtils.getTrustedToolResultImages === 'function'
          ? toolCallUtils.getTrustedToolResultImages(payload)
          : [],
        retryMessageId: options && options.retryMessageId,
        untrustedCompact,
      };
      const resultBodyMarkup = detailBodyBuilder
        ? detailBodyBuilder.buildDetailBodyMarkup(detailModel)
        : '';
      const artifactsMarkup = untrustedCompact ? '' : detailModel.artifacts.map((artifact) => renderArtifactTeaser(artifact)).join('');
      return `
        ${markerBannerMarkup}
        <div class="tool-result-row" data-tool-call-id="${escapeHtml(toolCallId)}" data-is-error="${isError ? 'true' : 'false'}"${severityAttr}>
          <div class="tool-result-header">
            <span class="tool-result-icon" aria-hidden="true">${escapeHtml(resultIconLabel)}</span>
            <span class="tool-result-label">${escapeHtml(String(payload.tool_name || 'Result'))}</span>
            ${durationLabel ? `<span class="tool-result-duration">${escapeHtml(durationLabel)}</span>` : ''}
          </div>
          ${buildMermaidFallbackBlockMarkup(payload, domToken, untrustedCompact ? { ...(options || {}), untrustedCompact: true } : options)}
          ${resultBodyMarkup}
          ${artifactsMarkup}
        </div>
      `;
    }

    return {
      buildApprovalGapMarkup,
      buildToolCallRowMarkup,
      buildToolResultRowMarkup,
    };
  }

  return {
    createTurnRowToolRenderUtils,
    getToolStatusSeverity,
    setToolRowExpansion,
    getToolRowExpansion,
    hasToolRowExpansionOverrides,
    getToolRowExpansionResetEpoch,
    clearToolRowExpansionOverrides,
    clearToolRowExpansionOverridesForSession,
    materializeToolRowDetails, forgetToolRowDetails,
  };
});
