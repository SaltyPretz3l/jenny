'use strict';

// The phone's own words for Jenny's settings (row 277, G14), and where each key stands. A key that is not here is shown
// under More with the PC's label.
const sectionsOf = (jt) => [
  ['look', jt('remote.pwa.pc.look', 'Look')],
  ['chats', jt('remote.pwa.shell.chats', 'Chats')],
  ['alerts', jt('remote.pwa.jennySettings.alerts', 'Alerts on your PC')],
  ['memory', jt('remote.pwa.jennySettings.memory', 'Memory')],
  ['editor', jt('remote.pwa.jennySettings.editor', 'Code editor')],
  ['more', jt('remote.pwa.message.more', 'More')],
];

// [key, section, glyph, label], in the order each card lists them.
const knownSettings = (jt) => [
  ['palette', 'look', 'theme', jt('remote.pwa.jennySettings.palette', 'Palette')],
  ['typography', 'look', 'text', jt('remote.pwa.jennySettings.font', 'Font')],
  ['font_scale', 'look', 'text', jt('remote.pwa.settings.textSize', 'Text size')],
  ['chat_width', 'look', 'chat', jt('remote.pwa.jennySettings.chatWidth', 'Chat width')],
  ['app_zoom_percent', 'look', 'pc', jt('remote.pwa.jennySettings.appSize', 'App size')],
  ['default_run_mode', 'chats', 'play', jt('remote.pwa.jennySettings.runMode', 'New chats start in')],
  ['transcript_view_default', 'chats', 'chat', jt('remote.pwa.jennySettings.transcript', 'Show in chats')],
  ['time_format_24h', 'chats', 'clock', jt('remote.pwa.jennySettings.time24', '24-hour time')],
  ['ui_language', 'chats', 'text', jt('remote.pwa.jennySettings.language', 'Language')],
  ['notifications_enabled', 'alerts', 'bell', jt('remote.pwa.jennySettings.notifications', 'Notifications')],
  ['notifications_sound', 'alerts', 'bell', jt('remote.pwa.jennySettings.sound', 'Play a sound')],
  ['notifications_only_when_unfocused', 'alerts', 'bell', jt('remote.pwa.jennySettings.background', 'Only when Jenny is in the background')],
  ['notifications_category_replies', 'alerts', 'bell', jt('remote.pwa.jennySettings.replies', 'A reply is ready')],
  ['notifications_category_failures', 'alerts', 'bell', jt('remote.pwa.jennySettings.failures', 'A run fails')],
  ['notifications_category_permissions', 'alerts', 'bell', jt('remote.pwa.jennySettings.permissions', 'Jenny needs permission')],
  ['notifications_category_questions', 'alerts', 'bell', jt('remote.pwa.jennySettings.questions', 'Jenny asks or has a plan')],
  ['notifications_category_reminders', 'alerts', 'bell', jt('remote.pwa.jennySettings.reminders', 'A reminder is due')],
  ['memory_take_notes', 'memory', 'pen', jt('remote.pwa.jennySettings.takeNotes', 'Jenny takes notes')],
  ['memory_ask_before_saving', 'memory', 'shield', jt('remote.pwa.jennySettings.askSaving', 'Ask before saving')],
  ['memory_pause_saving', 'memory', 'stop', jt('remote.pwa.jennySettings.pauseSaving', 'Pause saving')],
  ['memory_use_in_chats', 'memory', 'chat', jt('remote.pwa.jennySettings.useMemory', 'Use memory in chats')],
  ['editor_font_size', 'editor', 'text', jt('remote.pwa.jennySettings.fontSize', 'Font size')],
  ['editor_tab_size', 'editor', 'file', jt('remote.pwa.jennySettings.tabSize', 'Tab size')],
  ['editor_auto_save', 'editor', 'check', jt('remote.pwa.jennySettings.autoSave', 'Auto save')],
];

// The choices the phone words itself; every other choice keeps the PC's label.
const optionWords = (jt) => ({
  default_run_mode: {
    ask: jt('remote.pwa.chat.modeAsk', 'Ask'),
    plan: jt('remote.pwa.chat.modePlan', 'Plan'),
    propose: jt('remote.pwa.chat.modePlanPlus', 'Plan Plus'),
  },
  transcript_view_default: {
    answers: jt('remote.pwa.jennySettings.answers', 'Answers'),
    thinking: jt('remote.pwa.chat.thinking', 'Thinking'),
    everything: jt('remote.pwa.jennySettings.everything', 'Everything'),
  },
  editor_auto_save: {
    off: jt('remote.pwa.full.off', 'Off'),
    afterDelay: jt('remote.pwa.jennySettings.afterPause', 'After a pause'),
    onFocusChange: jt('remote.pwa.jennySettings.leaveFile', 'When you leave the file'),
    onWindowChange: jt('remote.pwa.jennySettings.leaveWindow', 'When you leave the window'),
  },
});

const needsWindow = (jt) => jt('remote.pwa.jennySettings.needsWindow', 'Open Jenny\'s window on your PC to change this.');

// The PC's refusals of a change, by their detail.
const refusalWords = (jt) => ({
  needs_window: () => needsWindow(jt),
  setting_not_allowed: () => jt('remote.pwa.jennySettings.notAllowed', 'This one can only be changed on your PC.'),
  bad_setting: () => jt('remote.pwa.jennySettings.badValue', 'Your PC did not accept that value.'),
  setting_not_saved: () => jt('remote.pwa.jennySettings.notSaved', 'Your PC could not save it.'),
});

module.exports = { sectionsOf, knownSettings, optionWords, needsWindow, refusalWords };
