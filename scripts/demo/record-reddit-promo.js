'use strict';
/* global window, document */

// Owner-run recording of a local Team session with two automated clients.
// The model server returns a scripted edit and sketch. The app handles
// approval, writes the sample file and displays the diff.
//
// Usage:
//   node scripts/demo/record-reddit-promo.js
//   node scripts/demo/record-reddit-promo.js --clean
//   npm run demo:encode -- --mp4-only demo-team-showcase

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { pollReadiness } = require('../dev/capture-ui');
const { buildPreloadBundle } = require('../build/build-preload');
const { normalizeState } = require('../../services/shell-config-state');
const { createTeamService } = require('../../services/team/team-service');
const { DISCLOSURE_VERSION } = require('../../shared/setup-disclosure');
const { RECORDING } = require('./demo-scenes');
const { OVERLAY_INSTALL_SCRIPT, DEMO_STYLE_CSS, typingDelays } = require('./demo-presentation');
const { startMockLocalLlmServer } = require('./demo-local-servers');
const { setupTeamDemo } = require('./demo-scene-drivers');
const { trackDirectory, trackProcess } = require('../../tests/helpers/resource-cleanup');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const OUTPUT_DIR = path.join(REPO_ROOT, 'artifacts', 'demo');
const MEDIA_DIR = path.join(REPO_ROOT, 'docs', 'media');
const BASENAME = 'demo-team-showcase';
const READY_TIMEOUT_MS = 90_000;
const UI_TIMEOUT_MS = 25_000;
const SETTLE_TIMEOUT_MS = 60_000;

const {
  SCOREBOARD_JS, SCOREBOARD_CSS, OLD_SCOREBOARD_BLOCK, NEW_SCOREBOARD_BLOCK, FINAL_REPLY_WITH_SKETCH,
} = require('./reddit-promo-fixtures');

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

function createPromoProfile({ mockLlmBaseUrl, mockLlmModel }) {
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
  let mockPort = 8033;
  try { mockPort = Number(new URL(mockLlmBaseUrl).port) || 8033; } catch (_err) { /* default */ }
  shellConfig.windowUi = { ...shellConfig.windowUi, appZoomPercent: RECORDING.appZoomPercent };
  shellConfig.preferredEngineType = 'openai-compatible';
  shellConfig.localEngines = {
    ...shellConfig.localEngines,
    openaiCompatible: {
      ...shellConfig.localEngines?.openaiCompatible,
      port: mockPort,
      apiUrl: mockLlmBaseUrl,
    },
  };
  shellConfig.offlineIntelligence = {
    ...shellConfig.offlineIntelligence,
    preferredLocalModel: mockLlmModel,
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
    const hasToolResult = messages.some((m) => m?.role === 'tool');

    if (systemText.includes('concise title') || systemText.includes('short title') || systemText.includes('chat title')) {
      return { content: 'Undo the last point' };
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
    appVersion: '1.14.3',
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

async function typeHuman(page, text, delayMs, seed) {
  const delays = typingDelays(text, delayMs, seed);
  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i += 1) {
    await page.keyboard.type(chars[i]);
    if (delays[i] > 0) await page.waitForTimeout(delays[i]);
  }
}

async function main() {
  const clean = process.argv.includes('--clean');
  await buildPreloadBundle({ root: REPO_ROOT });

  const mockLlm = await startMockLocalLlmServer({
    modelId: 'scripted-demo',
    responder: buildResponder(),
    chunkDelayMs: 18,
  });
  const { base, profile } = createPromoProfile({
    mockLlmBaseUrl: mockLlm.baseUrl,
    mockLlmModel: mockLlm.modelId,
  });

  let app = null;
  const headlessMembers = [];
  try {
    const { _electron: electron } = require('playwright-core');
    app = await electron.launch({
      args: [
        '.',
        `--force-device-scale-factor=${RECORDING.deviceScaleFactor}`,
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        '--disable-features=CalculateNativeWinOcclusion',
      ],
      cwd: REPO_ROOT,
      env: {
        ...scrubbedJennyEnv(),
        JENNY_AGENT_DEV: '1',
        JENNY_USER_DATA_DIR: profile,
        JENNY_WINDOW_REVEAL_INACTIVE: '1',
        JENNY_ENABLE_SANDBOX_DEFAULT_ON: '0',
        JENNY_ENABLE_TOKEN_BUDGET: '0',
        ELECTRON_ENABLE_LOGGING: '1',
      },
    });
    trackProcess({ pid: app.process()?.pid });

    const page = await app.firstWindow();
    await page.waitForFunction(() => Boolean(window.__jennyAgent), null, { timeout: READY_TIMEOUT_MS });
    await pollReadiness(page, READY_TIMEOUT_MS);

    const [width, height] = await page.evaluate(() => [window.innerWidth, window.innerHeight]);
    const captureWidth = RECORDING.captureWidth;
    const captureHeight = Math.round((captureWidth * height) / width / 2) * 2;
    console.log(`viewport=${width}x${height}, capture=${captureWidth}x${captureHeight}, scale=${RECORDING.deviceScaleFactor}`);

    // Pre-roll 1: Open Team tab FIRST so rendererTeamStore subscribes cleanly,
    // then deploy the loopback host, share Sam’s PC, and create Scoreboard.
    await page.click('#teamTopRailTab');
    await page.waitForTimeout(400);
    const teamSetup = await setupTeamDemo(page, {
      teamName: 'Game Night Crew',
      displayName: 'Sam',
      deviceLabel: 'Sam’s PC',
      projectName: 'Scoreboard',
      chatTitle: 'Undo the last point',
      seedMessage: '',
    });
    const { teamId, projectId, sessionId } = teamSetup;

    // Pre-roll 2: Seed real Team project files & enable read+write tools on the Project Chat.
    const fileSeed = await page.evaluate(async ({ tId, pId, sId, jsText, cssText }) => {
      const team = window.jennyShell.team;
      const w1 = await team.projectFileWrite({ team_id: tId, project_id: pId, path: 'src/scoreboard.js', text: jsText, expected_sha256: null });
      const w2 = await team.projectFileWrite({ team_id: tId, project_id: pId, path: 'styles/scoreboard.css', text: cssText, expected_sha256: null });
      await team.conversationOpen({ team_id: tId, session_id: sId });
      const prefs = await team.conversationPreferences({
        team_id: tId,
        session_id: sId,
        team_tools: { read: true, write: true },
      });
      await team.chatChannelCreate({ team_id: tId, name: 'game-night', topic: 'Friday rules, snacks & scoreboard ideas' }).catch(() => {});
      return { w1, w2, prefs };
    }, { tId: teamId, pId: projectId, sId: sessionId, jsText: SCOREBOARD_JS, cssText: SCOREBOARD_CSS });
    if (!fileSeed?.w1?.ok || !fileSeed?.prefs?.ok) {
      throw new Error(`Team project file/prefs seed failed: ${JSON.stringify(fileSeed)}`);
    }

    // Pre-roll 3: Join two automated clients (Maya & Jo) over the Rust/iroh bridge.
    const maya = await joinHeadlessMember({ page, teamId, displayName: 'Maya', label: 'Maya Laptop' });
    headlessMembers.push(maya);
    const jo = await joinHeadlessMember({ page, teamId, displayName: 'Jo', label: 'Jo Mini-PC' });
    headlessMembers.push(jo);

    // Add Maya & Jo to the Scoreboard project as writers, seed #team and DMs with flavor text.
    await page.evaluate(async ({ tId, pId, mayaId, joId }) => {
      const team = window.jennyShell.team;
      await team.projectAddMember({ team_id: tId, project_id: pId, member_id: mayaId, role: 'writer' });
      await team.projectAddMember({ team_id: tId, project_id: pId, member_id: joId, role: 'writer' });

      // #team flavor text from Sam
      await team.chatPost({ team_id: tId, channel_id: 'team', text: 'I’ll leave my PC on if you want to try it.' }).catch(() => {});

      // Direct messages with Maya & Jo so the sidebar Direct Messages section is populated.
      const dmMaya = await team.chatDmOpen({ team_id: tId, member_ids: [mayaId] });
      if (dmMaya?.ok && dmMaya.channel_id) {
        await team.chatPost({ team_id: tId, channel_id: dmMaya.channel_id, text: 'Try again now. I had it turned off.' }).catch(() => {});
      }
      const dmJo = await team.chatDmOpen({ team_id: tId, member_ids: [joId] });
      if (dmJo?.ok && dmJo.channel_id) {
        await team.chatPost({ team_id: tId, channel_id: dmJo.channel_id, text: 'See you at 7.' }).catch(() => {});
      }
    }, { tId: teamId, pId: projectId, mayaId: maya.memberId, joId: jo.memberId });

    // Have Maya & Jo post messages in #team and the project chat.
    await maya.service.handle('chatPost', {
      team_id: teamId,
      channel_id: 'team',
      text: 'Are we still playing Friday?',
    });
    await jo.service.handle('chatPost', {
      team_id: teamId,
      channel_id: 'team',
      text: 'Yep. I’ll bring the cards.',
    });

    // Wait briefly so Maya & Jo's project membership propagates before posting in Project Chat.
    await new Promise((resolve) => setTimeout(resolve, 400));
    const mayaPost = await maya.service.handle('conversationMessagePost', {
      team_id: teamId,
      project_id: projectId,
      session_id: sessionId,
      text: 'Sam, you gave yourself two points last night.',
    });
    if (!mayaPost?.ok) {
      throw new Error(`Maya Project Chat post failed: ${JSON.stringify(mayaPost)}`);
    }
    const joPost = await jo.service.handle('conversationMessagePost', {
      team_id: teamId,
      project_id: projectId,
      session_id: sessionId,
      text: "I saw that too.",
    });
    if (!joPost?.ok) {
      throw new Error(`Jo Project Chat post failed: ${JSON.stringify(joPost)}`);
    }

    // Refresh Sam's Team tab & open "Undo the last point".
    await page.evaluate(() => window.rendererTeamStore?.getTeamStore?.()?.refreshAll?.());
    const convSelector = `[data-team-tab-action="conv-open"][data-session-id="${sessionId}"]`;
    await page.waitForSelector(convSelector, { state: 'visible', timeout: UI_TIMEOUT_MS });
    await page.click(convSelector);
    const teamInputSelector = 'textarea[data-project-input="prompt"], [data-team-region="composer"] textarea';
    await page.waitForSelector(teamInputSelector, { state: 'visible', timeout: UI_TIMEOUT_MS });
    await page.waitForFunction(
      () => (document.body.innerText || '').includes('I saw that too.') && (document.body.innerText || '').includes('Maya'),
      null,
      { timeout: UI_TIMEOUT_MS }
    );
    await page.waitForTimeout(700);

    // Install presentation overlay & start single-take recording inside Team!
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
    fs.mkdirSync(MEDIA_DIR, { recursive: true });
    const webmPath = path.join(OUTPUT_DIR, `${BASENAME}.webm`);

    await page.addStyleTag({ content: DEMO_STYLE_CSS });
    await page.evaluate(OVERLAY_INSTALL_SCRIPT);
    await page.evaluate(({ cleanMode, x, y }) => {
      window.__demoPresentation.setCleanMode(cleanMode);
      window.__demoPresentation.setCrossfade(false);
      window.__demoPresentation.show(x, y);
    }, {
      cleanMode: clean,
      x: Math.round(width * 0.85),
      y: Math.round(height * 0.55),
    });
    await page.mouse.move(Math.round(width * 0.85), Math.round(height * 0.55));
    await page.waitForTimeout(300);

    const centerOf = async (selector, { offsetX = null } = {}) => {
      const loc = page.locator(selector).first();
      await loc.scrollIntoViewIfNeeded();
      const box = await loc.boundingBox();
      if (!box) throw new Error(`No layout box for ${selector}`);
      const x = typeof offsetX === 'number' ? Math.round(box.x + offsetX) : Math.round(box.x + box.width / 2);
      return { x, y: Math.round(box.y + box.height / 2) };
    };
    const glideAndClick = async (selector, ms, opts = {}) => {
      const target = await centerOf(selector, opts);
      const from = await page.evaluate(() => window.__demoPresentation.position());
      const dist = Math.hypot(target.x - from.x, target.y - from.y);
      const duration = ms || Math.max(380, Math.min(820, Math.round(dist * 0.9)));
      await page.evaluate(({ x, y, d }) => window.__demoPresentation.moveTo(x, y, d), { ...target, d: duration });
      await page.mouse.move(target.x, target.y, { steps: 4 });
      await page.waitForTimeout(100);
      await page.evaluate(() => window.__demoPresentation.press());
      await page.mouse.click(target.x, target.y);
      await page.waitForTimeout(120);
    };
    const setCaption = (text) => page.evaluate((t) => window.__demoPresentation.setCaption(t), text);

    await page.screencast.start({ path: webmPath, size: { width: captureWidth, height: captureHeight } });
    const startedAt = Date.now();

    // BEAT 1: Show live 3-member Team with Maya & Jo's messages, DMs, and shared PC
    await setCaption('Scripted demo · I hit + twice.');
    await page.waitForTimeout(1100);

    // BEAT 2: Sam summons @Jenny to sketch the Undo flow and edit src/scoreboard.js in Team
    await glideAndClick(teamInputSelector, 480);
    await typeHuman(page, '@Jenny can you add undo to scoreboard.js and sketch how it works?', 24, 31);
    await page.waitForTimeout(200);
    await page.keyboard.press('Enter');
    await setCaption('I asked Jenny to add undo.');

    // BEAT 3: Real Team approval card pops up -> brief hold -> click Allow once
    const teamApproveBtn = '.tool-approval-block .tool-approve-btn:not([disabled])';
    await page.waitForSelector(teamApproveBtn, { state: 'visible', timeout: SETTLE_TIMEOUT_MS });
    await setCaption('I’ll allow this edit once.');
    await page.waitForTimeout(1200);
    await glideAndClick(teamApproveBtn, 480);
    await setCaption('');

    // BEAT 4: Wait for Jenny's final reply + sketch iframe
    await page.waitForFunction(
      () => (document.body.innerText || '').includes('The button still needs wiring up'),
      null,
      { timeout: SETTLE_TIMEOUT_MS }
    );
    await page.waitForFunction(
      () => Array.from(document.querySelectorAll('.team-shell iframe')).some((el) => el.offsetHeight > 80),
      null,
      { timeout: 6_000 }
    ).catch(() => {});
    await page.waitForTimeout(900);

    // BEAT 5: Open Team's dedicated Changes / Diff panel (Work | Changes | Files | Thread)
    // and click the scoreboard.js change row to display the dedicated file diff + Revert view!
    await setCaption('What changed in scoreboard.js?');
    const openSideBtn = '.team-work-block [data-project-action="turn-open"]:visible';
    await glideAndClick(openSideBtn, 420);
    const changesTab = '.team-col__tabs .inv-segmented-option[data-value="changes"]:visible';
    await page.waitForSelector(changesTab, { state: 'visible', timeout: UI_TIMEOUT_MS });
    await glideAndClick(changesTab, 380);
    const changeRow = '[data-changes-action="open"]:visible';
    await page.waitForSelector(changeRow, { state: 'visible', timeout: UI_TIMEOUT_MS });
    await page.waitForTimeout(300);
    await glideAndClick(changeRow, 380);
    await page.waitForSelector('[data-team-changes-part="body"] .file-diff-body', {
      state: 'visible',
      timeout: UI_TIMEOUT_MS,
    });
    await page.waitForTimeout(900);
    await page.screenshot({ path: path.join(MEDIA_DIR, 'hero-team-diff.png') });

    // BEAT 6: Maya follows up about the button.
    await setCaption('');
    await maya.service.handle('conversationMessagePost', {
      team_id: teamId,
      project_id: projectId,
      session_id: sessionId,
      text: 'Can we put the button far away from the plus sign?',
    });
    await page.waitForFunction(
      () => (document.body.innerText || '').includes('far away from the plus sign'),
      null,
      { timeout: 10_000 }
    );
    await page.evaluate(() => {
      const work = document.querySelector('.team-work-block');
      let node = work ? work.parentElement : document.querySelector('[data-team-region="timeline"]');
      while (node && node !== document.body) {
        if (node.scrollHeight > node.clientHeight + 20) {
          node.scrollTo({ top: node.scrollHeight, behavior: 'smooth' });
          break;
        }
        node = node.parentElement;
      }
    });
    await page.waitForTimeout(800);
    await page.screenshot({ path: path.join(MEDIA_DIR, 'hero-team.png') });
    await page.waitForTimeout(2000);
    await setCaption('');
    await page.waitForTimeout(250);

    const recordedMs = Date.now() - startedAt;
    await page.screencast.stop();

    const meta = {
      id: 'team-showcase',
      outputBasename: BASENAME,
      recordedAt: new Date().toISOString(),
      recordedMs,
      leadInMs: 200,
      tailHoldMs: 1500,
      captureWidth,
      captureHeight,
      deviceScaleFactor: RECORDING.deviceScaleFactor,
      clean,
    };
    fs.writeFileSync(path.join(OUTPUT_DIR, `${BASENAME}.meta.json`), JSON.stringify(meta, null, 2), 'utf8');
    console.log(`recorded ${BASENAME}: ${(recordedMs / 1000).toFixed(1)}s -> ${webmPath}`);
  } catch (error) {
    try {
      const page = app?.windows?.()?.[0];
      if (page) {
        fs.mkdirSync(OUTPUT_DIR, { recursive: true });
        await page.screenshot({ path: path.join(OUTPUT_DIR, `${BASENAME}.failure.png`) });
        console.error(`failure screenshot -> ${path.join(OUTPUT_DIR, `${BASENAME}.failure.png`)}`);
      }
    } catch (_err) { /* best effort */ }
    throw error;
  } finally {
    for (const member of headlessMembers) {
      try { await member.service.stopAll(); } catch (_err) { /* best effort */ }
    }
    if (app) {
      try { await app.close(); } catch (_err) { /* already closed */ }
    }
    await mockLlm.close();
    for (const dir of [base, ...headlessMembers.map((m) => m.dir)]) {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_err) { /* best effort */ }
    }
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error && error.stack ? error.stack : String(error));
    process.exitCode = 1;
  });
}
