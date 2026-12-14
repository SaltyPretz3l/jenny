'use strict';
/* global document */

// Renders Jenny's 1280x640 GitHub Social Preview banner from real repository
// assets (build/icon.png, Anastasia + Fraunces fonts, Slate palette tokens, and
// optional docs/media/hero-workbench.png) via headless Chromium/Edge/Chrome.
//
// Usage (from repo root):
//   node scripts/demo/render-social-preview.js
//   node scripts/demo/render-social-preview.js --screenshot docs/media/hero-workbench.png
//   node scripts/demo/render-social-preview.js --out path/to/output.png --no-screenshot

const fs = require('node:fs');
const path = require('node:path');

const { SOCIAL_PREVIEW_SIZE, buildSocialPreviewHtml } = require('./social-preview-template');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_OUTPUT = path.join(REPO_ROOT, 'artifacts', 'demo', 'jenny-social-preview-1280x640.png');
const DEFAULT_HERO_SHOT = path.join(REPO_ROOT, 'docs', 'media', 'hero-workbench.png');

function parseArgs(argv = process.argv.slice(2)) {
  let outPath = DEFAULT_OUTPUT;
  let screenshotPath = null;
  let disableScreenshot = false;
  let htmlOnlyPath = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--out' && argv[index + 1]) {
      outPath = path.resolve(argv[index + 1]);
      index += 1;
    } else if (arg === '--screenshot' && argv[index + 1]) {
      screenshotPath = path.resolve(argv[index + 1]);
      index += 1;
    } else if (arg === '--no-screenshot') {
      disableScreenshot = true;
    } else if (arg === '--html-out' && argv[index + 1]) {
      htmlOnlyPath = path.resolve(argv[index + 1]);
      index += 1;
    }
  }
  if (!disableScreenshot && !screenshotPath && fs.existsSync(DEFAULT_HERO_SHOT)) {
    screenshotPath = DEFAULT_HERO_SHOT;
  }
  return { outPath, screenshotPath, htmlOnlyPath };
}

async function launchBrowser(chromium) {
  const attempts = [
    { headless: true, channel: 'msedge' },
    { headless: true, channel: 'chrome' },
    { headless: true },
  ];
  let lastError = null;
  for (const options of attempts) {
    try {
      return await chromium.launch(options);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('No Chromium, Edge, or Chrome binary available.');
}

async function renderSocialPreview({ outPath, screenshotPath, htmlOnlyPath, repoRoot = REPO_ROOT } = {}) {
  const html = buildSocialPreviewHtml({ repoRoot, screenshotPath });
  if (htmlOnlyPath) {
    fs.mkdirSync(path.dirname(htmlOnlyPath), { recursive: true });
    fs.writeFileSync(htmlOnlyPath, html, 'utf8');
    return { htmlOnlyPath };
  }
  const { chromium } = require('playwright-core');
  const browser = await launchBrowser(chromium);
  try {
    const page = await browser.newPage({
      viewport: SOCIAL_PREVIEW_SIZE,
      deviceScaleFactor: 1,
    });
    await page.setContent(html, { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    await page.screenshot({ path: outPath, type: 'png' });
    return { outPath };
  } finally {
    await browser.close();
  }
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  const result = await renderSocialPreview(parsed);
  process.stdout.write(`Rendered ${result.outPath || result.htmlOnlyPath}\n`);
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`${error && error.stack ? error.stack : String(error)}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  parseArgs,
  renderSocialPreview,
  DEFAULT_OUTPUT,
  DEFAULT_HERO_SHOT,
};
