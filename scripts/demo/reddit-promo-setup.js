'use strict';
/* global window */

// Setup helpers for the Reddit Team showcase recorder (record-reddit-promo.js): the throwaway profile, the scripted
// model's responder, and the automated teammates who join the loopback Team host as their own devices.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { normalizeState } = require('../../services/shell-config-state');
const { createTeamService } = require('../../services/team/team-service');
const { DISCLOSURE_VERSION } = require('../../shared/setup-disclosure');
const { RECORDING } = require('./demo-scenes');
const { trackDirectory } = require('../../tests/helpers/resource-cleanup');
const {
  OLD_SCOREBOARD_BLOCK, NEW_SCOREBOARD_BLOCK, FINAL_REPLY_WITH_SKETCH, JO_REPLY,
} = require('./reddit-promo-fixtures');

const APP_VERSION = require('../../package.json').version;

function scrubbedJennyEnv() {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('JENNY_'))
  );
}

function createInMemorySecureStore() {
  const map = new Map();
  return {
    getStatus: () => ({ ready: true, available: true, backend: 'dpapi' }),
    get: (key) => (map.has(key) ? map.get(key) : null),
    set: (key, value) => { map.set(key, value); },
    delete: (key) => { map.delete(key); },
  };
}

async function glimmerEndpoint() {
  const baseUrl = 'http://127.0.0.1:18453/v1';
  const modelId = 'Muse-Glimmer-1.5-30B-UD-Q4_K_XL';
  const response = await fetch(baseUrl + '/models', { redirect: 'error', signal: AbortSignal.timeout(5000) });
  const models = await response.json();
  if (!response.ok || models.data?.length !== 1 || models.data[0].id !== modelId) {
    throw new Error('Expected only ' + modelId + ' on ' + baseUrl);
  }
  return { baseUrl, modelId };
}

async function waitForLiveReply(member, ids, prompt) {
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    const { snapshot } = await member.service.handle('conversationOpen', ids);
    if (!snapshot) throw new Error('Missing Team conversation');
    const index = snapshot.messages.findLastIndex(m => m.role === 'user' && m.author?.member_id === member.memberId &&
      m.content?.includes(prompt.replace(/^@Jenny /, '')));
    const reply = snapshot.messages.slice(index + 1).findLast(m => m.role === 'assistant' && (!m.kind || m.kind === 'message') && m.content);
    if (index >= 0 && reply && !snapshot.active_turn) {
      console.log(member.displayName, reply.content);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  throw new Error('No saved Glimmer answer for ' + member.displayName);
}

function createPromoProfile({ baseUrl, modelId }) {
  const { base, profile } = require('../dev/capture-ui').seedProfile();
  trackDirectory(base);
  const now = Date.now();
  fs.writeFileSync(path.join(profile, 'window-state.json'), JSON.stringify({
    version: 1,
    normalBounds: { x: 80, y: 60, width: 1600, height: 930 },
    isMaximized: true,
    displayId: null,
    updatedAt: new Date(now).toISOString(),
  }, null, 2), 'utf8');

  const shellConfigPath = path.join(profile, 'shell-config.json');
  const shellConfig = normalizeState(JSON.parse(fs.readFileSync(shellConfigPath, 'utf8')));
  shellConfig.windowUi = { ...shellConfig.windowUi, appZoomPercent: RECORDING.appZoomPercent };
  shellConfig.preferredEngineType = 'openai-compatible';
  shellConfig.localEngines = {
    ...shellConfig.localEngines,
    openaiCompatible: {
      ...shellConfig.localEngines?.openaiCompatible,
      port: Number(new URL(baseUrl).port),
      apiUrl: baseUrl,
    },
  };
  shellConfig.offlineIntelligence = {
    ...shellConfig.offlineIntelligence,
    preferredLocalModel: modelId,
  };
  shellConfig.commandSandbox = { ...shellConfig.commandSandbox, enabled: false, intro: 'done' };
  shellConfig.setup = {
    ...shellConfig.setup,
    acknowledgedVersion: DISCLOSURE_VERSION,
    acknowledgedAt: new Date(now).toISOString(),
    steps: { ...shellConfig.setup?.steps, acknowledgement: 'done' },
  };
  fs.writeFileSync(shellConfigPath, JSON.stringify(shellConfig, null, 2), 'utf8');

  return { base, profile };
}

function buildResponder() {
  return (parsed) => {
    const messages = Array.isArray(parsed?.messages) ? parsed.messages : [];
    const textOf = (msg) => {
      if (!msg) return '';
      if (typeof msg.content === 'string') return msg.content;
      if (Array.isArray(msg.content)) {
        return msg.content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('\n');
      }
      return '';
    };
    const systemText = messages.filter((m) => m?.role === 'system').map(textOf).join('\n').toLowerCase();
    // The router sends full history, so Jo's turn also carries Maya's earlier tool result: decide on the latest ask.
    const lastUser = [...messages].reverse().find((m) => m?.role === 'user');
    const lastUserIndex = messages.lastIndexOf(lastUser);
    const hasToolResult = messages.slice(lastUserIndex + 1).some((m) => m?.role === 'tool');

    if (systemText.includes('concise title') || systemText.includes('short title') || systemText.includes('chat title')) {
      return { content: 'Undo the last point' };
    }
    if (textOf(lastUser).toLowerCase().includes('undo twice')) {
      return { content: JO_REPLY };
    }
    if (!hasToolResult) {
      return {
        content: 'I’ll save each score change so we can undo the last one.',
        tool_calls: [{
          id: 'call_team_scoreboard_undo_1',
          name: 'edit_file',
          arguments: {
            file_path: 'src/scoreboard.js',
            old_string: OLD_SCOREBOARD_BLOCK,
            new_string: NEW_SCOREBOARD_BLOCK,
          },
        }],
      };
    }
    return { content: FINAL_REPLY_WITH_SKETCH };
  };
}

async function waitForMemberOnline(service, teamId, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = await service.handle('status', {});
    const row = Array.isArray(status?.teams)
      ? status.teams.find((t) => t && t.team_id === teamId && t.state === 'online' && t.member_state === 'active')
      : null;
    if (row) return row;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const finalStatus = await service.handle('status', {});
  throw new Error(`Headless member did not come online for ${teamId}: ${JSON.stringify(finalStatus)}`);
}

async function joinHeadlessMember({ page, teamId, displayName, label, role = 'member' }) {
  const created = await page.evaluate(async ({ id, memberRole }) => {
    const team = window.jennyShell.team;
    const inv = await team.inviteCreate({ team_id: id, role: memberRole });
    if (!inv?.ok) return { ok: false, step: 'inviteCreate', inv };
    const rev = await team.inviteReveal({ team_id: id, invite_id: inv.invite_id });
    if (!rev?.ok) return { ok: false, step: 'inviteReveal', rev };
    return { ok: true, invite: rev.invite };
  }, { id: teamId, memberRole: role });
  if (!created?.ok || !created.invite) {
    throw new Error(`Could not create invite for ${displayName}: ${JSON.stringify(created)}`);
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `jenny-demo-${displayName.toLowerCase()}-`));
  trackDirectory(dir);
  const store = createInMemorySecureStore();
  const service = createTeamService({
    userDataPath: dir,
    getSecureStore: () => store,
    appVersion: APP_VERSION,
    protocolVersion: 1,
  });
  service.startExisting();

  const joined = await service.handle('join', {
    invite: created.invite,
    display_name: displayName,
    label,
  });
  if (!joined?.ok) {
    await service.stopAll();
    throw new Error(`${displayName} join failed: ${JSON.stringify(joined)}`);
  }

  // Admit the member if the host placed them in pending state.
  const memberId = await page.evaluate(async ({ id, targetName }) => {
    const team = window.jennyShell.team;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const res = await team.members({ team_id: id });
      const found = (res?.members || []).find((m) => m && m.display_name === targetName);
      if (found) {
        if (found.state === 'pending') {
          await team.memberAdmit({ team_id: id, member_id: found.member_id });
        }
        return found.member_id;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return '';
  }, { id: teamId, targetName: displayName });
  if (!memberId) {
    await service.stopAll();
    throw new Error(`Could not locate ${displayName} in team roster`);
  }

  await waitForMemberOnline(service, teamId);
  return { service, dir, memberId, displayName };
}

module.exports = {
  glimmerEndpoint,
  waitForLiveReply,
  scrubbedJennyEnv,
  createPromoProfile,
  buildResponder,
  joinHeadlessMember,
};
