'use strict';

/* The one line that tells the model the browser exists but is off in this chat (row 117). Without it
 * the model has no way to know, so a request to use a website goes wrong with no explanation. */

const { forcedLocalInference } = require('./api-provider-sidecar-config');

const BROWSER_OFF_NOTE = 'The browser tool is off in this chat. If the user asks you to open, visit or act on a website, '
  + 'tell them they can turn on Browser in the tools menu by the message box, and do that before trying anything else.';

// Row 229: turns sent from a paired Remote Control device never offer Browser or Computer, even when Desktop has
// the chat switch on. Tell the model the exact reason so it never tells the user to flip a toggle that will not apply.
const REMOTE_BROWSER_OFF_NOTE = 'This turn was sent from a paired Remote Control device, where the browser tool is desktop-only '
  + 'and unavailable for this turn (even if Browser is turned on for this chat on Desktop). If the user asks you to open, visit '
  + 'or act on a website, tell them Browser can only be used from Desktop Jenny and ask them to send the request from Desktop instead of toggling it again.';

/** The note, or '' when turning Browser on would not help or it is already on. */
function browserOffNote(service, sessionId, { planMode = false, remoteControl = false } = {}) {
  if (planMode || service?.featureFlags?.tools_browser_use_enabled !== true || !service.toolExecutor?.browserUse || forcedLocalInference(service)) return '';
  if ((service.configService?.getChatUiState?.()?.safetyMode || 'normal') !== 'normal') return '';
  const session = service.sessionStore?.peekSession?.(sessionId);
  if (!session) return '';
  if (remoteControl === true) return REMOTE_BROWSER_OFF_NOTE;
  return session.tool_category_overrides?.browser_use !== true ? BROWSER_OFF_NOTE : '';
}

// Row 196: the same line for the real mouse and keyboard. Kept distinct from Browser so models never
// treat website or browser tasks as blocked when Computer is off while Browser is on.
const COMPUTER_OFF_NOTE = 'The computer tool (for desktop programs outside the browser) is off in this chat. '
  + 'It is separate from the browser tool — do not treat browser or website tasks as blocked by this. '
  + 'Only if the user asks you to use a desktop program with the mouse and keyboard, '
  + 'tell them they can turn on Computer in the tools menu by the message box, and do that before trying anything else.';

const REMOTE_COMPUTER_OFF_NOTE = 'This turn was sent from a paired Remote Control device, where the computer tool '
  + '(for desktop programs outside the browser) is desktop-only and unavailable for this turn (even if Computer is turned on '
  + 'for this chat on Desktop). It is separate from the browser tool — do not treat browser or website tasks as blocked by this. '
  + 'Only if the user asks you to use a desktop program with the mouse and keyboard, tell them Computer can only be used from Desktop Jenny '
  + 'and ask them to send the request from Desktop.';

/** The note, or '' when turning Computer on would not help (flag off, not Windows, not normal safety, sandbox on) or it is on. */
function computerOffNote(service, sessionId, { planMode = false, remoteControl = false } = {}) {
  if (planMode || service?.featureFlags?.tools_computer_use_enabled !== true || !service.toolExecutor?.computerUse) return '';
  if ((service.platform || process.platform) !== 'win32') return '';
  // The tool gate's own checks, failing closed the same way: a note never offers what the gate would hide.
  if (require('./computer-use-tool-gate').blockedBy(service, { engine: false }) !== null) return '';
  const session = service.sessionStore?.peekSession?.(sessionId);
  if (!session) return '';
  if (remoteControl === true) return REMOTE_COMPUTER_OFF_NOTE;
  return session.tool_category_overrides?.computer_use !== true ? COMPUTER_OFF_NOTE : '';
}

const WEB_SEARCH_OFF_NOTE = 'Web search is turned off in Settings > Tools. If the user asks for live or up-to-date '
  + 'web information, let them know they can turn on Web search in Settings > Tools (unless Force local is enabled) '
  + 'rather than guessing or claiming you searched the web.';

/** The note when web search is explicitly off and allowed by local-only / safety policy, or ''. */
function webSearchOffNote(service, sessionId, { planMode = false, remoteControl = false } = {}) {
  if (planMode || remoteControl || !service) return '';
  if ((service.configService?.getChatUiState?.()?.safetyMode || 'normal') === 'strict') return '';
  if (forcedLocalInference(service)) return '';
  const configState = service.configService?.getState?.();
  if (configState?.offlineIntelligence?.mode === 'local_only') return '';
  const session = service.sessionStore?.peekSession?.(sessionId);
  if (session?.lockdown === true) return '';
  const webGloballyOff = configState?.tools?.web === false;
  const webSessionOff = session?.tool_category_overrides?.web === false;
  return webGloballyOff || webSessionOff ? WEB_SEARCH_OFF_NOTE : '';
}

/** Combined session-level off-notes for leading system context (`chat_tool_notes`), or ''. */
function chatToolOffNotes(service, sessionId, { planMode = false, remoteControl = false } = {}) {
  return [
    browserOffNote(service, sessionId, { planMode, remoteControl }),
    computerOffNote(service, sessionId, { planMode, remoteControl }),
    webSearchOffNote(service, sessionId, { planMode, remoteControl }),
  ].filter(Boolean).join('\n\n');
}

module.exports = {
  BROWSER_OFF_NOTE,
  REMOTE_BROWSER_OFF_NOTE,
  COMPUTER_OFF_NOTE,
  REMOTE_COMPUTER_OFF_NOTE,
  WEB_SEARCH_OFF_NOTE,
  browserOffNote,
  computerOffNote,
  webSearchOffNote,
  chatToolOffNotes,
};
