'use strict';

// Pure HTML template builder for Jenny's 1280x640 GitHub Social Preview banner.
// Uses Jenny's real brand assets directly from the repository:
//   - build/icon.png                 (real desktop app icon)
//   - assets/fonts/anastasia.woff2   (real Jenny brand wordmark face)
//   - assets/fonts/fraunces-roman.woff2
//   - styles/palette-slate.css       (exact Slate dark surface & ice-blue tokens)
//   - optional real screenshot       (e.g. docs/media/hero-workbench.png)

const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SOCIAL_PREVIEW_SIZE = Object.freeze({ width: 1280, height: 640 });

// Minimal Lucide 24x24 icon paths (matches @iconify-json/lucide in package.json).
const ICONS = Object.freeze({
  terminal: '<polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  smartphone: '<rect width="14" height="20" x="5" y="2" rx="2" ry="2"/><path d="M12 18h.01"/>',
  board: '<rect width="7" height="9" x="3" y="3" rx="1"/><rect width="7" height="5" x="14" y="3" rx="1"/><rect width="7" height="9" x="14" y="12" rx="1"/><rect width="7" height="5" x="3" y="16" rx="1"/>',
});

function escapeHtml(text) {
  return String(text || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function fileToDataUri(filePath, mimeType) {
  const bytes = fs.readFileSync(filePath);
  return `data:${mimeType};base64,${bytes.toString('base64')}`;
}

function readPackageVersion(repoRoot = REPO_ROOT) {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  return String(pkg.version || '').trim();
}

function iconSvg(name) {
  const body = ICONS[name] || '';
  return `<svg class="card-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" `
    + `stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

function renderRightColumn({ screenshotDataUri }) {
  if (screenshotDataUri) {
    return `
      <div class="shot-stage">
        <div class="shot-frame">
          <img class="shot-img" src="${screenshotDataUri}" alt="Jenny desktop workbench screenshot" />
        </div>
        <div class="shot-caption">
          <span class="dot dot--accent"></span>
          <span>Real desktop capture · Monaco + LSP + Debugger · Docked approvals</span>
        </div>
      </div>`;
  }

  const cards = [
    {
      icon: 'terminal',
      tag: 'IDE + TOOLCHAINS',
      title: 'Monaco, real LSP & built-in debugger',
      body: 'Language server diagnostics feed straight back into edits. CMake, Cargo, npm & Dev Containers.',
      accent: 'accent',
    },
    {
      icon: 'users',
      tag: 'ZERO-CLOUD TEAM',
      title: 'Up to 8 teammates & pooled local GPUs',
      body: 'Join on your LAN by pairing code or QR. @Jenny rooms, Second Eyes review, and pre-edit Revert.',
      accent: 'lavender',
    },
    {
      icon: 'smartphone',
      tag: 'REMOTE CONTROL',
      title: 'Approve & steer turns from your phone',
      body: 'Opt-in QR-paired PWA over Tailscale or Wi-Fi. Chats, files, and keys never leave your PC.',
      accent: 'success',
    },
    {
      icon: 'board',
      tag: 'VISUAL WORKBENCH',
      title: 'Live Browser loop & JSON Canvas boards',
      body: 'Gliding cursor + amber approval spotlight, Live App tab, and co-authored .canvas architecture maps.',
      accent: 'amber',
    },
  ];

  const markup = cards.map((card) => `
    <article class="feature-card">
      <div class="feature-card__top">
        <span class="feature-card__icon feature-card__icon--${card.accent}">${iconSvg(card.icon)}</span>
        <span class="feature-card__tag">${escapeHtml(card.tag)}</span>
      </div>
      <h2 class="feature-card__title">${escapeHtml(card.title)}</h2>
      <p class="feature-card__body">${escapeHtml(card.body)}</p>
    </article>`).join('\n');

  return `<div class="feature-stack">${markup}</div>`;
}

function buildSocialPreviewHtml({
  repoRoot = REPO_ROOT,
  version = readPackageVersion(repoRoot),
  screenshotPath = null,
} = {}) {
  const iconUri = fileToDataUri(path.join(repoRoot, 'build', 'icon.png'), 'image/png');
  const anastasiaUri = fileToDataUri(path.join(repoRoot, 'assets', 'fonts', 'anastasia.woff2'), 'font/woff2');
  const frauncesUri = fileToDataUri(path.join(repoRoot, 'assets', 'fonts', 'fraunces-roman.woff2'), 'font/woff2');
  const screenshotDataUri = screenshotPath && fs.existsSync(screenshotPath)
    ? fileToDataUri(screenshotPath, screenshotPath.toLowerCase().endsWith('.jpg') ? 'image/jpeg' : 'image/png')
    : null;

  const badgeText = version ? `v${escapeHtml(version)} · MIT` : 'MIT';
  const rightMarkup = renderRightColumn({ screenshotDataUri });

  return `<!doctype html>
<html lang="en" data-palette="slate">
<head>
<meta charset="utf-8" />
<style>
  @font-face {
    font-family: "Anastasia";
    src: url("${anastasiaUri}") format("woff2");
    font-weight: 400;
    font-style: normal;
  }
  @font-face {
    font-family: "Fraunces";
    src: url("${frauncesUri}") format("woff2");
    font-weight: 400 700;
    font-style: normal;
  }

  /* Exact Slate tokens from styles/palette-slate.css & styles/foundation.css */
  :root {
    --bg-base: #15181c;
    --bg-sidebar: #121519;
    --bg-surface: #1c2025;
    --bg-surface-2: #252a30;
    --border-subtle: rgba(168, 176, 188, 0.09);
    --border-default: rgba(168, 176, 188, 0.16);
    --border-strong: rgba(168, 176, 188, 0.28);
    --text-primary: #f6f7f9;
    --text-secondary: #d0d5dc;
    --text-muted: #a7aeb8;
    --text-decorative: #858d98;
    --accent: #7fb6dd;
    --accent-strong: #9ccbec;
    --accent-amber: #d9a860;
    --text-success-soft: #9dd6b4;
    --holo-lavender: #a396c9;
    --font-brand: "Anastasia", "Fraunces", serif;
    --font-body: "Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, sans-serif;
    --font-mono: "Cascadia Code", "JetBrains Mono", ui-monospace, Consolas, monospace;
  }

  * { box-sizing: border-box; margin: 0; padding: 0; }

  html, body {
    width: ${SOCIAL_PREVIEW_SIZE.width}px;
    height: ${SOCIAL_PREVIEW_SIZE.height}px;
    overflow: hidden;
    background: var(--bg-base);
    color: var(--text-primary);
    font-family: var(--font-body);
    -webkit-font-smoothing: antialiased;
  }

  .canvas {
    position: relative;
    width: ${SOCIAL_PREVIEW_SIZE.width}px;
    height: ${SOCIAL_PREVIEW_SIZE.height}px;
    padding: 52px 60px;
    display: grid;
    grid-template-columns: ${screenshotDataUri ? '0.92fr 1.08fr' : '1.04fr 0.96fr'};
    gap: 48px;
    align-items: center;
    background: var(--bg-base);
  }

  /* Quiet Slate Reactive-Grid dot field (exact --widget-reactive-grid-dot-idle tone) */
  .dot-grid {
    position: absolute;
    inset: 0;
    background-image: radial-gradient(rgba(168, 176, 188, 0.17) 1.25px, transparent 1.25px);
    background-size: 28px 28px;
    mask-image: radial-gradient(ellipse at 72% 48%, rgba(0, 0, 0, 0.85) 18%, rgba(0, 0, 0, 0.25) 62%, transparent 92%);
    pointer-events: none;
  }

  /* Subtle top structural hairline (echoes Slate titlebar seam) */
  .top-seam {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    height: 3px;
    background: linear-gradient(90deg, var(--accent) 0%, rgba(127, 182, 221, 0.28) 46%, transparent 100%);
  }

  .left {
    position: relative;
    z-index: 2;
    display: flex;
    flex-direction: column;
    gap: 22px;
  }

  .brand-row {
    display: flex;
    align-items: center;
    gap: 18px;
  }

  .app-icon {
    width: 64px;
    height: 64px;
    display: block;
    filter: drop-shadow(0 8px 18px rgba(0, 0, 0, 0.45));
  }

  .brand-lockup {
    display: flex;
    align-items: center;
    gap: 14px;
  }

  .wordmark {
    font-family: var(--font-brand);
    font-size: 60px;
    font-weight: 400;
    line-height: 0.9;
    letter-spacing: 0.02em;
    color: var(--text-primary);
  }

  .version-pill {
    padding: 5px 11px;
    border-radius: 999px;
    font-family: var(--font-mono);
    font-size: 12.5px;
    font-weight: 500;
    color: var(--accent-strong);
    background: var(--bg-surface);
    border: 1px solid rgba(127, 182, 221, 0.34);
  }

  .headline {
    font-size: 42px;
    font-weight: 650;
    line-height: 1.13;
    letter-spacing: -0.025em;
    color: var(--text-primary);
  }

  .headline .accent {
    color: var(--accent-strong);
  }

  .subhead {
    font-size: 18.5px;
    line-height: 1.5;
    color: var(--text-secondary);
    max-width: 560px;
  }

  .meta-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    margin-top: 4px;
  }

  .chip {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 7px 13px;
    border-radius: 8px;
    background: var(--bg-sidebar);
    border: 1px solid var(--border-default);
    font-family: var(--font-mono);
    font-size: 12.5px;
    color: var(--text-secondary);
  }

  .dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    flex-shrink: 0;
  }
  .dot--accent { background: var(--accent); }
  .dot--success { background: var(--text-success-soft); }
  .dot--amber { background: var(--accent-amber); }

  .repo-footer {
    margin-top: 6px;
    padding-top: 16px;
    border-top: 1px solid var(--border-subtle);
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-family: var(--font-mono);
    font-size: 13px;
    color: var(--text-muted);
  }

  .repo-footer strong {
    color: var(--text-primary);
    font-weight: 600;
  }

  /* Right column: Architectural Slate cards (fallback) OR real desktop capture */
  .right {
    position: relative;
    z-index: 2;
    display: flex;
    align-items: center;
    justify-content: center;
    height: 100%;
  }

  .feature-stack {
    width: 100%;
    display: flex;
    flex-direction: column;
    gap: 11px;
  }

  .feature-card {
    padding: 13px 17px;
    border-radius: 11px;
    background: var(--bg-surface);
    border: 1px solid var(--border-default);
    box-shadow: 0 2px 10px rgba(0, 0, 0, 0.28);
    display: flex;
    flex-direction: column;
    gap: 5px;
  }

  .feature-card__top {
    display: flex;
    align-items: center;
    gap: 9px;
  }

  .feature-card__icon {
    width: 28px;
    height: 28px;
    border-radius: 7px;
    background: var(--bg-sidebar);
    border: 1px solid var(--border-subtle);
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }

  .feature-card__icon--accent { color: var(--accent-strong); }
  .feature-card__icon--lavender { color: var(--holo-lavender); }
  .feature-card__icon--success { color: var(--text-success-soft); }
  .feature-card__icon--amber { color: var(--accent-amber); }

  .feature-card__tag {
    font-family: var(--font-mono);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.07em;
    color: var(--text-muted);
  }

  .feature-card__title {
    font-size: 16.5px;
    font-weight: 650;
    letter-spacing: -0.01em;
    color: var(--text-primary);
  }

  .feature-card__body {
    font-size: 13.5px;
    line-height: 1.42;
    color: var(--text-muted);
  }

  /* Real screenshot stage (when hero-workbench.png is present) */
  .shot-stage {
    width: 100%;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .shot-frame {
    width: 100%;
    border-radius: 14px;
    overflow: hidden;
    background: var(--bg-sidebar);
    border: 1px solid var(--border-strong);
    box-shadow: 0 20px 54px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(255, 255, 255, 0.04) inset;
  }

  .shot-img {
    width: 100%;
    height: auto;
    display: block;
  }

  .shot-caption {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-family: var(--font-mono);
    font-size: 12px;
    color: var(--text-muted);
  }
</style>
</head>
<body>
  <main class="canvas">
    <div class="dot-grid"></div>
    <div class="top-seam"></div>

    <section class="left">
      <div class="brand-row">
        <img class="app-icon" src="${iconUri}" alt="Jenny icon" />
        <div class="brand-lockup">
          <span class="wordmark">Jenny</span>
          <span class="version-pill">${badgeText}</span>
        </div>
      </div>

      <h1 class="headline">
        The local-first AI coding workstation that keeps <span class="accent">you</span> in the driver's seat.
      </h1>

      <p class="subhead">
        Built for Ollama, managed llama-server, vLLM &amp; Strata—with optional cloud BYOK. Every step visible, every edit approval-gated, zero telemetry.
      </p>

      <div class="meta-chips">
        <span class="chip"><span class="dot dot--accent"></span>Ollama · llama-server · vLLM · Strata</span>
        <span class="chip"><span class="dot dot--success"></span>Zero Telemetry</span>
        <span class="chip"><span class="dot dot--amber"></span>Windows · Linux (exp) · macOS (exp)</span>
      </div>

      <div class="repo-footer">
        <strong>github.com/SaltyPretz3l/jenny</strong>
        <span>Free &amp; Open Source</span>
      </div>
    </section>

    <section class="right">
      ${rightMarkup}
    </section>
  </main>
</body>
</html>`;
}

module.exports = {
  SOCIAL_PREVIEW_SIZE,
  buildSocialPreviewHtml,
  readPackageVersion,
};
