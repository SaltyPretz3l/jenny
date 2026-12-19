'use strict';
/* global window */

// Pre-roll scene drivers for the owner-run demo recorder (scripts/demo/record-demo-clips.js).
// Isolated from the main loop so Team loopback deployment and paired mobile-PWA
// Remote Control setup stay concise, auditable, and easy to unit-test.

const path = require('node:path');

const PHONE_VIEWPORT = Object.freeze({ width: 390, height: 844 });
const PHONE_CAPTURE_SIZE = Object.freeze({ width: 390, height: 844 });
const PAIR_TIMEOUT_MS = 25_000;

async function launchPhoneBrowser(chromium) {
  const attempts = [
    { headless: true },
    { headless: true, channel: 'msedge' },
    { headless: true, channel: 'chrome' },
  ];
  let lastError = null;
  for (const options of attempts) {
    try {
      return await chromium.launch(options);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('No Chromium, Edge, or Chrome binary available for remote-control phone capture.');
}

function resolveTokens(text, tokens = {}) {
  let out = String(text || '');
  for (const [key, value] of Object.entries(tokens || {})) {
    if (value === undefined || value === null) continue;
    out = out.split(`{{${key}}}`).join(String(value));
  }
  return out;
}

async function setupTeamDemo(page, {
  teamName = 'Core Team',
  displayName = 'Alex',
  deviceLabel = 'Workstation',
  projectName = 'Ledger CLI',
  chatTitle = 'Currency parsing fix',
  seedMessage = 'Heads up: parseAmount drops leading $ signs on imported CSV rows.',
  onlineTimeoutMs = 20_000,
} = {}) {
  const result = await page.evaluate(async (opts) => {
    const team = window.jennyShell?.team;
    if (!team) return { ok: false, reason: 'team_bridge_missing' };

    const deployed = await team.hostDeploy({
      name: opts.teamName,
      display_name: opts.displayName,
      label: opts.deviceLabel,
    });
    if (!deployed?.ok) return { ok: false, step: 'hostDeploy', result: deployed };
    if (deployed?.owner?.state === 'failed') {
      return { ok: false, step: 'hostDeploy.owner', result: deployed };
    }

    const waitOnline = async () => {
      const deadline = Date.now() + (Number(opts.onlineTimeoutMs) || 20_000);
      let lastStatus = null;
      while (Date.now() < deadline) {
        lastStatus = await team.status();
        const rows = Array.isArray(lastStatus?.teams) ? lastStatus.teams : [];
        const live = rows.find((row) => row && row.team_id && row.state === 'online' && row.member_state === 'active') || null;
        if (live) return { live, status: lastStatus };
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      return { live: null, status: lastStatus };
    };

    let online = await waitOnline();
    const teamId = online.live?.team_id || online.status?.teams?.[0]?.team_id || deployed?.owner?.team_id || deployed?.team?.team_id || '';
    if (!online.live || !teamId) {
      return { ok: false, step: 'waitOnline', deployed, status: online.status };
    }

    await team.hostFileTools?.({ on: true }).catch(() => {});
    // Enabling host file tools can briefly restart the local host; wait until
    // the client manager is back online before creating the project.
    await new Promise((resolve) => setTimeout(resolve, 400));
    online = await waitOnline();
    if (!online.live) {
      return { ok: false, step: 'waitOnlineAfterFileTools', status: online.status };
    }
    await team.shareSet?.({ team_id: teamId, on: true, confirmed: true }).catch(() => {});

    let project = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      project = await team.projectCreate({ team_id: teamId, name: opts.projectName });
      if (project?.ok) break;
      const reason = project?.error?.reason || '';
      if (reason !== 'team_not_connected' && reason !== 'team_not_found') break;
      await new Promise((resolve) => setTimeout(resolve, 500));
      await waitOnline();
    }
    if (!project?.ok) return { ok: false, step: 'projectCreate', result: project };
    const projectId = project.project?.project_id || project.project?.id || project.project_id || '';

    const conv = await team.conversationCreate({
      team_id: teamId,
      project_id: projectId,
      title: opts.chatTitle,
    });
    if (!conv?.ok) return { ok: false, step: 'conversationCreate', result: conv };
    const sessionId = conv.session?.session_id || conv.session?.id || conv.conversation?.session_id || conv.session_id || '';
    if (!sessionId) return { ok: false, step: 'conversationCreate.id', result: conv };

    if (typeof team.conversationMessagePost === 'function' && opts.seedMessage) {
      await team.conversationMessagePost({
        team_id: teamId,
        project_id: projectId,
        session_id: sessionId,
        text: opts.seedMessage,
      }).catch(() => {});
    }

    const teamStore = window.rendererTeamStore?.getTeamStore?.();
    if (teamStore) {
      teamStore.wake?.();
      await teamStore.refreshAll?.();
    }

    return { ok: true, teamId, projectId, sessionId };
  }, { teamName, displayName, deviceLabel, projectName, chatTitle, seedMessage, onlineTimeoutMs });

  if (!result || result.ok !== true) {
    throw new Error(`setup-team failed: ${JSON.stringify(result || null)}`);
  }
  return result;
}

async function setupRemotePhoneDemo(desktopPage, {
  outputDir,
  phoneBasename,
  timeoutMs = PAIR_TIMEOUT_MS,
} = {}) {
  const pairing = await desktopPage.evaluate(async () => {
    const remote = window.jennyShell?.remote;
    if (!remote) return { ok: false, reason: 'remote_bridge_missing' };

    const updated = await remote.updateSettings({ enabled: true, allow_lan: true });
    const state = updated?.state || (await remote.getState({ detail: true }))?.state;
    const origins = Array.isArray(state?.origins) ? state.origins : [];
    const target = origins.find((entry) => entry.kind === 'lan') || origins[0];
    if (!target || !target.origin) {
      return { ok: false, step: 'origins', state };
    }
    const opened = await remote.openPairing({ origin: target.origin });
    const pairUrl = opened?.pairing?.url || '';
    if (!pairUrl) return { ok: false, step: 'openPairing', opened };
    const sessionId = window.__jennyAgent?.getStateSnapshot?.()?.currentSessionId || '';
    return { ok: true, pairUrl, origin: target.origin, sessionId };
  });

  if (!pairing || pairing.ok !== true) {
    throw new Error(`setup-remote-phone failed: ${JSON.stringify(pairing || null)}`);
  }

  const { chromium } = require('playwright-core');
  const browser = await launchPhoneBrowser(chromium);
  const context = await browser.newContext({
    viewport: PHONE_VIEWPORT,
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    colorScheme: 'dark',
  });
  const phonePage = await context.newPage();
  await phonePage.goto(pairing.pairUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });

  // Wait for the Remote Control PWA to complete pairing and render the shell.
  await phonePage.waitForSelector('[data-role="messages"], [data-session-id], [data-nav]', {
    state: 'visible',
    timeout: timeoutMs,
  });

  // Navigate directly into the active Desktop session if the phone landed on the list.
  if (pairing.sessionId) {
    const row = await phonePage.$(`[data-session-id="${pairing.sessionId}"]`);
    if (row) {
      await row.click();
      await phonePage.waitForSelector('[data-role="messages"]', {
        state: 'visible',
        timeout: timeoutMs,
      });
    }
  }

  const phoneWebmPath = path.join(outputDir, `${phoneBasename}.phone.webm`);
  return {
    browser,
    context,
    phonePage,
    phoneWebmPath,
    sessionId: pairing.sessionId,
    async startRecording() {
      await phonePage.screencast.start({
        path: phoneWebmPath,
        size: PHONE_CAPTURE_SIZE,
      });
    },
    async stopRecording() {
      try {
        await phonePage.screencast.stop();
      } catch (_error) {
        // Ignore if screencast did not start.
      }
    },
    async close() {
      try {
        await browser.close();
      } catch (_error) {
        // Already closed.
      }
    },
  };
}

module.exports = {
  PHONE_VIEWPORT,
  PHONE_CAPTURE_SIZE,
  resolveTokens,
  setupTeamDemo,
  setupRemotePhoneDemo,
};
