'use strict';
// JB-001: the question before an MCP stdio Test runs its command. It is asked from the main
// process with a native dialog, so a script in the page cannot answer it. The page only asks for a
// Test; what runs is exactly the command, arguments and environment shown here. A command too long to
// show in full is not run.
const { t } = require('../i18n-main');
const { formatExtraArgs } = require('../llama-server-extra-args');

const DETAIL_MAX = 4096;

function createMcpStdioConfirm({ dialogImpl = null, getMainWindow = () => null, log = () => {} } = {}) {
  return async function confirmStdio({ name, command, args, env } = {}) {
    if (!dialogImpl?.showMessageBox || typeof command !== 'string' || !command) return false;
    const line = formatExtraArgs([command, ...(Array.isArray(args) ? args : [])]);
    const envLines = Object.entries(env && typeof env === 'object' ? env : {})
      .map(([key, value]) => `${key}=${String(value)}`);
    const exact = [line, ...envLines].join('\n');
    if (exact.length > DETAIL_MAX) {
      await dialogImpl.showMessageBox(getMainWindow(), {
        type: 'warning',
        buttons: [t('main.dialog.mcp.stdioTooLongOk', 'OK')],
        noLink: true,
        message: t('main.dialog.mcp.stdioTooLong', 'The command for MCP connection “{name}” is too long to show in full, so Jenny did not run it.', { name: String(name || '') }),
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
      message: t('main.dialog.mcp.stdioQuestion', 'Run the command for MCP connection “{name}”?', { name: String(name || '') }),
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
