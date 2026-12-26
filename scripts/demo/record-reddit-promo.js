'use strict';
/* global window, document */

// Owner-run recording of a local Team session with two automated clients.
// The default server scripts the reply. --glimmer uses real local inference. The app handles
// approval, writes the sample file and displays the diff.
//
// Usage:
//   node scripts/demo/record-reddit-promo.js
//   node scripts/demo/record-reddit-promo.js --clean
//   node scripts/demo/record-reddit-promo.js --glimmer  (local server on 18453)
//   node scripts/demo/record-reddit-promo.js --palette slate   (default obsidian)
//   npm run demo:encode -- --mp4-only demo-team-showcase

const fs = require('node:fs');
const path = require('node:path');

const { pollReadiness } = require('../dev/capture-ui');
const { buildPreloadBundle } = require('../build/build-preload');
const { RECORDING } = require('./demo-scenes');
const { OVERLAY_INSTALL_SCRIPT, DEMO_STYLE_CSS } = require('./demo-presentation');
const { startMockLocalLlmServer } = require('./demo-local-servers');
const { setupTeamDemo } = require('./demo-scene-drivers');
const { trackProcess } = require('../../tests/helpers/resource-cleanup');
const {
  scrubbedJennyEnv, createPromoProfile, buildResponder, joinHeadlessMember, glimmerEndpoint, waitForLiveReply,
} = require('./reddit-promo-setup');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const OUTPUT_DIR = path.join(REPO_ROOT, 'artifacts', 'demo');
const MEDIA_DIR = path.join(REPO_ROOT, 'docs', 'media');
const live = process.argv.includes('--glimmer');
const BASENAME = live ? 'demo-team-glimmer' : 'demo-team-showcase';
const READY_TIMEOUT_MS = 90_000;
const UI_TIMEOUT_MS = 25_000;
const SETTLE_TIMEOUT_MS = 60_000;

const {
  SCOREBOARD_JS, SCOREBOARD_CSS, MAYA_ASK, JO_ASK, JO_REPLY,
} = require('./reddit-promo-fixtures');
const PALETTE = (() => {
  const i = process.argv.indexOf('--palette');
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : 'obsidian';
})();
// Each member's chat sprite (ids from shared/team-avatar-constants.js).
const AVATARS = Object.freeze({
  Sam: { avatar_icon: 'robot', avatar_color: 'emerald' },
  Maya: { avatar_icon: 'fox', avatar_color: 'coral' },
  Jo: { avatar_icon: 'owl', avatar_color: 'amber' },
});

async function main() {
  const clean = process.argv.includes('--clean');
  await buildPreloadBundle({ root: REPO_ROOT });

  const endpoint = live ? await glimmerEndpoint() : await startMockLocalLlmServer({
    modelId: 'scripted-demo',
    responder: buildResponder(),
    // About 14 words a second after a short think: readable, and nearer a local model than an instant wall of text.
    chunkDelayMs: 70,
    firstTokenDelayMs: 1100,
  });
  const { base, profile } = createPromoProfile(endpoint);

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

    // Pin a dark palette (a fresh profile follows the system theme, which is light here) and reload so it applies.
    const appliedPalette = await page.evaluate((paletteId) => {
      const KEY = 'jenny.appearance.v2';
      let current;
      try { current = JSON.parse(window.localStorage.getItem(KEY) || '{}') || {}; } catch (_err) { current = {}; }
      window.localStorage.setItem(KEY, JSON.stringify({ ...current, paletteId, followSystemTheme: false }));
      return paletteId;
    }, PALETTE);
    await page.reload();
    // Startup readiness events fire once per app launch, not per reload; the backend is already ready, so wait on the page.
    await page.waitForFunction(() => Boolean(window.__jennyAgent && window.jennyShell?.team), null, { timeout: READY_TIMEOUT_MS });
    await page.waitForSelector('#teamTopRailTab', { state: 'visible', timeout: READY_TIMEOUT_MS });
    await page.waitForTimeout(1500);
    console.log(`palette=${appliedPalette}`);

    // A small or headless display (a monitor off falls back to 1024x768) would cramp the take: render a fixed viewport instead.
    const initialWidth = await page.evaluate(() => window.innerWidth);
    if (initialWidth < 1280) {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(500);
      console.log(`display too small (${initialWidth}px wide): emulating a 1440x900 viewport`);
    }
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
    const ids = { team_id: teamId, session_id: sessionId };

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

    // Give each member their own chat sprite: Sam through his desktop, Maya and Jo through their own clients.
    const samAvatar = await page.evaluate(({ tId, avatar }) => window.jennyShell.team.profileSet({ team_id: tId, ...avatar }),
      { tId: teamId, avatar: AVATARS.Sam });
    if (!samAvatar?.ok) throw new Error(`Sam avatar failed: ${JSON.stringify(samAvatar)}`);
    for (const member of [maya, jo]) {
      const set = await member.service.handle('profileSet', { team_id: teamId, ...AVATARS[member.displayName] });
      if (!set?.ok) throw new Error(`${member.displayName} avatar failed: ${JSON.stringify(set)}`);
    }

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
    if (!live) {
      const samPost = await page.evaluate((args) => window.jennyShell.team.conversationMessagePost(args),
        { ...ids, project_id: projectId, text: 'It was an accident lol' });
      if (!samPost?.ok) throw new Error(`Sam Project Chat post failed: ${JSON.stringify(samPost)}`);
    }

    // Refresh Sam's Team tab & open "Undo the last point".
    await page.evaluate(() => window.rendererTeamStore?.getTeamStore?.()?.refreshAll?.());
    const convSelector = `[data-team-tab-action="conv-open"][data-session-id="${sessionId}"]`;
    await page.waitForSelector(convSelector, { state: 'visible', timeout: UI_TIMEOUT_MS });
    await page.click(convSelector);
    const teamInputSelector = 'textarea[data-project-input="prompt"], [data-team-region="composer"] textarea';
    await page.waitForSelector(teamInputSelector, { state: 'visible', timeout: UI_TIMEOUT_MS });
    await page.waitForFunction(
      (line) => document.body.innerText.includes(line) && document.body.innerText.includes('Maya'),
      live ? 'I saw that too.' : 'It was an accident lol',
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
      const duration = ms || Math.max(700, Math.min(1100, Math.round(dist * 1.3)));
      await page.evaluate(({ x, y, d }) => window.__demoPresentation.moveTo(x, y, d), { ...target, d: duration });
      await page.mouse.move(target.x, target.y, { steps: 4 });
      await page.waitForTimeout(duration + 250); // let the glide land and rest before the press
      await page.evaluate(() => window.__demoPresentation.press());
      if (live) await page.locator(selector).click({ timeout: UI_TIMEOUT_MS });
      else await page.mouse.click(target.x, target.y);
      await page.waitForTimeout(400);
    };
    // Stills through CDP: page.screenshot re-applies viewport emulation and makes the recording jump in size.
    const cdp = await page.context().newCDPSession(page);
    const still = async (name) => {
      if (live) return;
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(MEDIA_DIR, name), Buffer.from(data, 'base64'));
    };
    const setCaption = (text) => page.evaluate((t) => window.__demoPresentation.setCaption(t), live ? '' : text);

    await page.screencast.start({ path: webmPath, size: { width: captureWidth, height: captureHeight } });
    const startedAt = Date.now();

    // A teammate's authenticated ask, as their own Jenny sends it: a typing cue, then conversationSend (Enter on text
    // naming @Jenny). The turn runs on the team's shared PC (Sam's), not the asker's.
    for (const member of [maya, jo]) {
      const opened = await member.service.handle('conversationOpen', { team_id: teamId, session_id: sessionId });
      if (!opened?.ok) throw new Error(`${member.displayName} could not open the Project Chat: ${JSON.stringify(opened)}`);
    }
    const memberAsks = async (member, text) => {
      await member.service.handle('conversationTyping', { team_id: teamId, project_id: projectId, session_id: sessionId }).catch(() => {});
      await page.waitForTimeout(2000);
      const sent = await member.service.handle('conversationSend', { team_id: teamId, session_id: sessionId, prompt: text });
      if (!sent?.ok) throw new Error(`${member.displayName} ask failed: ${JSON.stringify(sent)}`);
      return sent;
    };

    const samSays = async (line) => {
      const input = page.locator(teamInputSelector).first();
      await input.focus();
      await input.pressSequentially(line, { delay: 80 });
      await page.waitForTimeout(320);
      await input.press('Enter');
      await page.getByText(line, { exact: true }).first().waitFor({ timeout: UI_TIMEOUT_MS });
      const { snapshot } = await jo.service.handle('conversationOpen', ids);
      if (snapshot?.active_turn || !snapshot?.messages.some(m => m.kind === 'team_message' && m.content === line)) {
        throw new Error('Expected an ordinary Team message from Sam');
      }
      console.log('Sam posted to Team:', line);
    };

    // BEAT 1: Show live 3-member Team with the seeded game-night lines and Sam's shared PC
    await setCaption('Scripted demo · My friends are on laptops.');
    await page.waitForTimeout(live ? 1600 : 3000);
    if (live) await samSays('it was an accident lol');

    // BEAT 2: Maya asks @Jenny from her laptop; the turn goes to Sam's PC
    await setCaption('They can use the model on my PC.');
    const ask = live ? '@Jenny add undoLast() to src/scoreboard.js in one edit, then sketch how it works. Keep it short.' : MAYA_ASK;
    await memberAsks(maya, ask);

    // BEAT 3: Real Team approval card pops up on Sam's screen -> brief hold -> click Allow once
    let teamApproveBtn = '.tool-approval-block .tool-approve-btn:not([disabled])';
    await page.waitForSelector(teamApproveBtn, { state: 'visible', timeout: SETTLE_TIMEOUT_MS });
    await setCaption('Maya asked. I approved.');
    await page.waitForTimeout(2200);
    if (live) {
      const { snapshot } = await maya.service.handle('conversationOpen', ids);
      const pending = snapshot.pending_approvals;
      const approval = pending[0];
      const paths = approval?.exact_approval?.fields?.filter(field => field.name === 'file_path');
      if (pending.length !== 1 || approval.prompter_member_id !== maya.memberId ||
          approval.tool_name !== 'edit_file' || paths?.length !== 1 || paths[0].text !== 'src/scoreboard.js' ||
          !/^[\w-]+$/.test(approval.approval_id)) {
        throw new Error('Expected one edit_file for Maya on src/scoreboard.js');
      }
      teamApproveBtn += '[data-approval-scope="once"][data-approval-id="' + approval.approval_id + '"]';
    }
    await glideAndClick(teamApproveBtn);
    await setCaption('');

    // BEAT 4: Wait for Jenny's final reply + sketch iframe
    if (live) await waitForLiveReply(maya, ids, ask);
    else await page.waitForFunction(
      () => (document.body.innerText || '').includes('The button still needs wiring up'),
      null,
      { timeout: SETTLE_TIMEOUT_MS }
    );
    await page.waitForFunction(
      () => Array.from(document.querySelectorAll('.team-shell iframe')).some((el) => el.offsetHeight > 80),
      null,
      { timeout: 6_000 }
    ).catch(() => {});
    await page.waitForTimeout(live ? 3500 : 2000);

    // BEAT 5: Open Team's dedicated Changes / Diff panel (Work | Changes | Files | Thread)
    // and click the scoreboard.js change row to display the dedicated file diff + Revert view!
    await setCaption('What changed in scoreboard.js?');
    const openSideBtn = '.team-work-block [data-project-action="turn-open"]:visible';
    await glideAndClick(openSideBtn);
    const changesTab = '.team-col__tabs .inv-segmented-option[data-value="changes"]:visible';
    await page.waitForSelector(changesTab, { state: 'visible', timeout: UI_TIMEOUT_MS });
    await page.waitForTimeout(300);
    await glideAndClick(changesTab);
    const changeRow = '[data-changes-action="open"]:visible';
    await page.waitForSelector(changeRow, { state: 'visible', timeout: UI_TIMEOUT_MS });
    await page.waitForTimeout(500);
    await glideAndClick(changeRow);
    await page.waitForSelector('[data-team-changes-part="body"] .file-diff-body', {
      state: 'visible',
      timeout: UI_TIMEOUT_MS,
    });
    await page.waitForTimeout(1000);
    await still('hero-team-diff.png');
    await page.waitForTimeout(live ? 1000 : 1800);

    // BEAT 6: Jo asks a follow-up; it goes to Sam's PC too and Jenny answers without another edit.
    await setCaption('');
    const latest = '[data-project-action="latest"][data-visible="true"]';
    if (live && await page.locator(latest).isVisible()) await glideAndClick(latest);
    if (live) await samSays('there, now you can keep me honest');
    await memberAsks(jo, JO_ASK);
    if (live) await waitForLiveReply(jo, ids, JO_ASK);
    else await page.waitForFunction(
      (reply) => (document.body.innerText || '').includes(reply),
      JO_REPLY.slice(0, 40),
      { timeout: SETTLE_TIMEOUT_MS }
    );
    await page.waitForTimeout(3000);

    // BEAT 7: Maya's last line, then the closing hold.
    await maya.service.handle('conversationMessagePost', {
      team_id: teamId,
      project_id: projectId,
      session_id: sessionId,
      text: live ? 'Can we put the button far away from the plus sign lol' : 'Can we put the button far away from the plus sign?',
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
    await page.waitForTimeout(1500);
    await still('hero-team.png');
    await setCaption('Self-hosted. Free. Open source.');
    // No closing caption in a live take. The encoder already holds the last frame.
    await page.waitForTimeout(live ? 1500 : 3500);

    // Acceptance: exactly one applied edit (Jo's answer was awaited above; Sam's PC is the only shared node, so it served both).
    const fileCheck = await page.evaluate(async ({ tId, pId }) => window.jennyShell.team.projectFileRead({
      team_id: tId, project_id: pId, path: 'src/scoreboard.js',
    }), { tId: teamId, pId: projectId });
    const text = JSON.stringify(fileCheck ?? null); // shape-agnostic: the markers survive JSON escaping
    if (live) console.log(fileCheck?.text);
    if (!fileCheck?.ok || (!live && text.split('this.history.push').length !== 2) || text.split('undoLast()').length !== 2) {
      throw new Error(`Expected exactly one applied undo edit: ${JSON.stringify(fileCheck).slice(0, 400)}`);
    }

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
    await endpoint.close?.();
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
