/* renderer/app/renderer-app-shell-bindings-mcp.js
 * Controllers first bind against placeholder flags, reactivate after authoritative flags hydrate, and fail soft independently.
 */
(function (root) {
  'use strict';

  function bindSettingsSectionControllers(ctx) {
    const {
      state,
      windowRef,
      documentRef,
      callbacks,
      constants,
      registerCleanup,
      controllers: appControllers,
    } = ctx || {};
    const factories = [
      (windowRef.rendererMcpServers || {}).createMcpServersController,
      (windowRef.rendererKnowledgeFolders || {}).createKnowledgeFoldersController,
      (windowRef.rendererComputerSettings || {}).createComputerSettingsController,
      (windowRef.rendererOllamaHealth || {}).createOllamaHealthController,
    ];
    const controllers = [];
    // Old image chats are read-only plugin sessions; this only shows their notice.
    const pluginSessionController = windowRef.rendererPluginSessionController
      ?.createPluginSessionController?.({ state, windowRef, documentRef }) || null;
    pluginSessionController?.bind?.();
    if (pluginSessionController) {
      controllers.push(pluginSessionController);
      registerCleanup?.(() => pluginSessionController.dispose?.());
    }
    for (const factory of factories) {
      if (typeof factory !== 'function') {
        continue;
      }
      // Superset of deps: MCP consumes showToastMessage/showSessionActionError/
      // constants; Knowledge/Ollama ignore the extras. One shape keeps this loop
      // uniform.
      const controller = factory({
        state,
        windowRef,
        documentRef,
        appendClientLog: (...a) => callbacks?.appendClientLog?.(...a),
        showToastMessage: (...a) => callbacks?.showToastMessage?.(...a),
        showSessionActionError: (...a) => callbacks?.showSessionActionError?.(...a),
        openSettingsSection: (...a) => callbacks?.openSettingsSection?.(...a),
        refreshComposerToolToggles: (...a) => callbacks?.refreshComposerToolToggles?.(...a),
        setActiveView: (...a) => callbacks?.setActiveView?.(...a),
        constants: { TOAST_SOURCE: constants?.TOAST_SOURCE },
        overlayManager: appControllers?.overlayManager || null,
      }) || null;
      if (!controller) {
        continue;
      }
      controller.bind?.();
      controller.render?.();
      controllers.push(controller);
      registerCleanup?.(() => controller.dispose?.());
    }
    return {
      // Re-run each controller's idempotent feature (re)activation after the
      // real feature flags hydrate. Per-controller isolation: one controller's
      // re-sync throwing must not block the others.
      reactivate() {
        for (const controller of controllers) {
          try {
            controller.syncFeatureState?.();
          } catch (_error) {
            /* fail-soft */
          }
        }
      },
      // Re-sync scope-sensitive Settings sections (e.g., Knowledge folders)
      // when Settings opens or the active chat/project changes.
      syncScope() {
        for (const controller of controllers) {
          try {
            controller.syncScope?.();
          } catch (_error) {
            /* fail-soft */
          }
        }
      },
    };
  }

  root.rendererAppShellBindingsMcp = {
    bindSettingsSectionControllers,
  };
})(window);
