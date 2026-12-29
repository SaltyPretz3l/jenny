'use strict';
const { projectDecisionPause } = require('../backend/runtime-decision-control');
const { TOOL_ERROR_CODES } = require('../backend/error-codes');
const { getTrustedExecutionBinding } = require('../backend/session-execution-authority');
const { createProjectBrowserService } = require('../projects/project-browser-service');
const { createToolResourceClaim, projectToolResourceWait } = require('./tool-resource-execution');
const { createToolTestRunnerService } = require('./tool-test-runner-authority');
const CMP_ERROR_CODE_PATTERN = /^CMP-[A-Z-]+-\d{4}$/;

function normalizeToolErrorCode(error, fallback = TOOL_ERROR_CODES.EXECUTION_FAILED) {
  const candidate = String(
    error?.errorCode
    || error?.error_code
    || error?.code
    || ''
  ).trim();
  return CMP_ERROR_CODE_PATTERN.test(candidate) ? candidate : fallback;
}

// `call.input` is already a plain object: executePreApproved normalises it once.
async function executeResolvedTool(executor, call, context, {
    approvalState,
    policyDecision = null,
    startTime,
    tool,
  }) {
    const { callId, toolName, input } = call;

    executor._logger('DEBUG', 'tool.execution_started', { callId, toolName });

    const trustedExecution = getTrustedExecutionBinding(context.executionAuthority);
    if (Object.hasOwn(context, 'executionAuthority') && !trustedExecution) {
      return executor._errorResult(callId, toolName,
        `Tool "${toolName}" was cancelled because execution authority expired.`, startTime,
        { approvalState: 'cancelled', errorCode: TOOL_ERROR_CODES.DISABLED });
    }
    let resourceClaim;
    let policyDeniedResult = null;
    let producerStarted = false;
    let producerReturned = false;
    let resourceStatus = 'failed';
    const handoffCompletion = toolName === 'complete_session_handoff' && trustedExecution?.handoffPreparation != null;
    const deferredVerify = toolName === 'verify' && input.action !== 'list' && typeof context.beforeProducer === 'function';
    const startProducer = async () => {
      await context.beforeProducer?.();
      trustedExecution?.assertCurrent();
      const freshPolicyDecision = executor._evaluateToolPolicy(tool, input, context);
      const policyStillAllowsExecution = freshPolicyDecision.decision === 'auto'
        || (freshPolicyDecision.decision === 'ask' && policyDecision?.decision === 'ask');
      if (!policyStillAllowsExecution) {
        executor._logger('INFO', 'tool.denied', { callId, toolName, reason: 'policy_deny',
          policyDecisionId: freshPolicyDecision.id,
          matchedRuleId: freshPolicyDecision.matched_rule_id });
        policyDeniedResult = executor._errorResult(callId, toolName,
          `Tool "${toolName}" is denied by permission policy.`, startTime, {
            approvalState: 'denied', summary: `${toolName} denied`,
            errorCode: TOOL_ERROR_CODES.POLICY_DENIED,
            metadata: executor._policyDecisionMetadata(freshPolicyDecision),
          });
        throw new Error('Tool policy changed before producer start.');
      }
      producerStarted = true;
    };
    try {
      const scopedServices = trustedExecution?.services || null;
      const executionContext = {
      ...context,
      callId,
      pathPolicy: executor._pathPolicy,
      artifactService: scopedServices ? scopedServices.artifactService || null : executor._artifactService,
      worktreeService: scopedServices ? scopedServices.worktreeService || null : executor._worktreeService,
      automationService: scopedServices ? scopedServices.automationService || null : executor._automationService,
      // Discovery bound to the session's project root; there is no unscoped fallback.
      workspaceTargetsService: scopedServices ? scopedServices.workspaceTargetsService || null : null,
      // The language servers of exactly the session's project root (row 224 C8c); no unscoped fallback.
      workspaceLspService: scopedServices ? scopedServices.workspaceLspService || null : null,
      // The paused debugger of the session's project root (row 282); no unscoped fallback.
      workspaceDebugService: scopedServices ? scopedServices.workspaceDebugService || null : null,
      workspacePresentationService: scopedServices
        ? executor._workspacePresentationService?.forSessionAuthority?.(
          trustedExecution.authority, trustedExecution.sessionId
        ) || null
        : executor._workspacePresentationService,
      browserSessionService: scopedServices
        ? createProjectBrowserService(executor._browserSessionService, trustedExecution, {
          signal: context.abortSignal,
          allowEval: toolName === 'preview_test',
        })
        : executor._browserSessionService,
      // The executor may be a stub in session-runtime tests, so guard the lazy holder exactly.
      browserUseService: toolName === 'browser' && typeof executor._browserUse?.get === 'function' ? executor._browserUse.get() : null,
      computerUseService: toolName === 'computer' && typeof executor._computerUse?.get === 'function' ? executor._computerUse.get() : null,
      workspaceTestRunnerService: scopedServices
        ? toolName === 'verify' && scopedServices.workspaceTestRunnerService
          ? createToolTestRunnerService({
            service: scopedServices.workspaceTestRunnerService,
            executionAuthority: context.backendService?.sessionExecutionAuthority,
            binding: context.executionAuthority,
            callId,
            input,
            abortSignal: context.abortSignal,
            beforeProducer: deferredVerify ? startProducer : null,
          })
          : null
        : executor._workspaceTestRunnerService,
      homeAssistantService: scopedServices
        ? scopedServices.homeAssistantService || null : executor._homeAssistantService(),
      // Keyed by the trusted projectAuthority inside the tool, so the scoped
      // bundle does not need to carry it: fall back to the executor getter.
      projectNotesService: scopedServices?.projectNotesService
        || (typeof executor._projectNotesService === 'function' ? executor._projectNotesService() : null),
      configService: scopedServices ? scopedServices.configService || null : executor._configService,
      // Not project-scoped: the directory derives the caller's scope from the session itself.
      sessionDirectoryService: typeof executor._sessionDirectoryService === 'function'
        ? executor._sessionDirectoryService() : null,
      // Not project-scoped either: the port is profile-wide and the tool names the caller from its live binding.
      primarySettingsService: typeof executor._primarySettingsService === 'function'
        ? executor._primarySettingsService() : null,
      primaryChatManageService: typeof executor._primaryChatManageService === 'function'
        ? executor._primaryChatManageService() : null,
      primaryChatPlacementService: typeof executor._primaryChatPlacementService === 'function'
        ? executor._primaryChatPlacementService() : null,
      appViewService: typeof executor._appViewService === 'function' ? executor._appViewService() : null,
      primaryChatExportService: typeof executor._primaryChatExportService === 'function' ? executor._primaryChatExportService() : null,
      terminalToolsService: typeof executor._terminalToolsService === 'function' ? executor._terminalToolsService() : null,
      primaryScheduleService: typeof executor._primaryScheduleService === 'function'
        ? executor._primaryScheduleService() : null,
      refreshManagedConfig: executor._refreshManagedConfig,
      logger: executor._logger,
      };
      trustedExecution?.assertCurrent();
      // Decisions retain their live waiter; verify acquires its complete resource
      // set at the test runner.
      if (!handoffCompletion && !['ask_user', 'exit_plan_mode', 'verify'].includes(toolName)) {
        resourceClaim = createToolResourceClaim({ binding: context.executionAuthority,
          operationId: callId, toolName, input, required: !!context.backendService?.sessionRuntime });
        await resourceClaim?.admit();
        trustedExecution?.assertCurrent();
      }
      if (!deferredVerify) await startProducer();
      const result = await tool.execute(input, executionContext);
      producerReturned = true;
      resourceStatus = result.isError ? 'failed' : 'succeeded';
      const durationMs = Date.now() - startTime;
      const isError = result.isError || false;
      const errorCode = isError ? normalizeToolErrorCode(result) : '';
      executor._logger('DEBUG', 'tool.execution_completed', {
        callId,
        toolName,
        durationMs,
        isError,
        errorCode,
      });
      return {
        callId,
        toolName,
        content: result.content,
        summary: result.summary || tool.summarize(input),
        isError,
        approvalState,
        durationMs,
        metadata: executor._mergePolicyDecisionMetadata(result.metadata, policyDecision),
        // F27: an image_generate picture reaches a vision chat model like a preview_test screenshot.
        ...((toolName === 'image_generate' || toolName === 'run_view_look' || toolName === 'view_picture' || toolName === 'computer' || (toolName === 'preview_test' && input.screenshot === true)
          || (toolName === 'browser' && (input.action === 'screenshot' || input.action === 'wait')))
          && tool.category === 'builtin' && !isError ? { previewImage: result.previewImage } : {}),
        // Row 237: mid-turn per-chat worktree root rebinding crosses the bridge transiently.
        ...((toolName === 'worktree_select' || toolName === 'worktree_delete')
          && tool.category === 'builtin' && !isError && result.worktreeRootTransition
          ? { worktreeRootTransition: result.worktreeRootTransition } : {}),
        errorCode,
      };
    } catch (error) {
      if (policyDeniedResult) return policyDeniedResult;
      if (!producerStarted && projectToolResourceWait(error)) throw error;
      if (toolName === 'ask_user' && projectDecisionPause(error)) {
        producerReturned = true;
        throw error;
      }
      const durationMs = Date.now() - startTime;
      const errorCode = normalizeToolErrorCode(error);
      const errorMessage = String(error && error.message || error || 'Unknown error');

      executor._logger('ERROR', 'tool.execution_failed', {
        callId,
        toolName,
        durationMs,
        error: errorMessage,
        errorCode,
      });

      return {
        callId,
        toolName,
        content: `Error executing "${toolName}": ${errorMessage}`,
        summary: `${toolName} failed`,
        isError: true,
        approvalState,
        durationMs,
        metadata: executor._mergePolicyDecisionMetadata({}, policyDecision),
        errorCode,
      };
    } finally {
      await resourceClaim?.settle({ status: resourceStatus,
        cleanup: !producerStarted || producerReturned ? 'confirmed' : 'uncertain' });
    }
  }

module.exports = { executeResolvedTool };
