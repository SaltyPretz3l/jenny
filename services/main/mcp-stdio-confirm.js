'use strict';
// JB-001: the question before an MCP stdio Test runs its command. It is asked from the main
// process with a native dialog, so a script in the page cannot answer it. The page only asks for a
// Test; what runs is exactly the command, arguments and environment shown here. A command too long to
// show in full is not run.
const { t } = require('../i18n-main');
const { formatExtraArgs } = require('../llama-server-extra-args');

const DETAIL_MAX = 4096;
// JB-023: a stored row may hold line breaks, bidi controls or invisible characters that make the
// dialog read differently from what runs; each is shown as its code point instead. Combining marks,
// unassigned and private-use code points and the blank letters (Hangul fillers, braille blank) are
// shown the same way, and a literal `\u{` is doubled so it never reads as an escape.
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Mn}\p{Me}\p{Co}\p{Cn}\p{Cs}\u115F\u1160\u3164\uFFA0\u2800]/gu;
const visible = (text) => String(text).replace(/\\(?=u\{)/g, '\\\\')
  .replace(HIDDEN, (ch) => `\\u{${ch.codePointAt(0).toString(16).toUpperCase()}}`);

function createMcpStdioConfirm({ dialogImpl = null, getMainWindow = () => null, log = () => {} } = {}) {
  return async function confirmStdio({ name, command, args, env, readinessCommand, readinessArgs } = {}) {
    if (!dialogImpl?.showMessageBox || typeof command !== 'string' || !command) return false;
    const line = formatExtraArgs([command, ...(Array.isArray(args) ? args : [])].map(visible));
    const lines = [line];
    if (typeof readinessCommand === 'string' && readinessCommand) {
      lines.push(formatExtraArgs([readinessCommand, ...(Array.isArray(readinessArgs) ? readinessArgs : [])].map(visible)));
    }
    const envLines = Object.entries(env && typeof env === 'object' ? env : {})
      .map(([key, value]) => `${visible(key)}=${visible(value)}`);
    const shownName = visible(name || '');
    const exact = [...lines, ...envLines].join('\n');
    if (exact.length > DETAIL_MAX) {
      await dialogImpl.showMessageBox(getMainWindow(), {
        type: 'warning',
        buttons: [t('main.dialog.mcp.stdioTooLongOk', 'OK')],
        noLink: true,
        message: t('main.dialog.mcp.stdioTooLong', 'The command for MCP connection “{name}” is too long to show in full, so Jenny did not run it.', { name: shownName }),
      }).catch(() => {});
      try { log('INFO', 'mcp.stdio_confirm', { confirmed: false, reason: 'too_long' }); } catch (_error) { /* logging never breaks a result */ }
      return false;
    }
    const choice = await dialogImpl.showMessageBox(getMainWindow(), {
      type: 'warning',
      buttons: [
        t('main.dialog.mcp.stdioRun', 'Run inspection'),
        t('main.dialog.mcp.stdioCancel', 'Cancel'),
      ],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
      message: t('main.dialog.mcp.stdioQuestion', 'Run the command for MCP connection “{name}”?', { name: shownName }),
      detail: `${exact}\n\n${t(
        'main.dialog.mcp.stdioDetail',
        'Jenny starts this command once to see which tools it offers. It runs with your permissions.'
      )}`,
    });
    const confirmed = choice?.response === 0;
    try { log('INFO', 'mcp.stdio_confirm', { confirmed }); } catch (_error) { /* logging never breaks a result */ }
    return confirmed;
  };
}

module.exports = { createMcpStdioConfirm };
