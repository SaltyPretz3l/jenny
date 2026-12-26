'use strict';

// A risky command and the check it may need (row 277). The PC says when a check is due; the question is asked here,
// over whatever screen the tap came from, and the same command goes again once. Two commands that ask at the same
// time share one question. A check that was closed throws `check_needed`, which a screen reads as "nothing happened".

// What the sheet says is about to be allowed, for the commands where the tap alone does not make it plain.
const WHY = Object.freeze({
  'full_auto.arm': (jt) => jt('remote.pwa.check.fullAuto', 'In Full Auto, Jenny acts in this chat without asking you, until you turn it off or she restarts.'),
  'projects.create': (jt) => jt('remote.pwa.check.folder', 'Jenny can read and change the files in this folder, and your phones can read them.'),
  'projects.set_folder': (jt) => jt('remote.pwa.check.folder', 'Jenny can read and change the files in this folder, and your phones can read them.'),
  'connections.test': (jt) => jt('remote.pwa.check.test', 'Your PC connects to it, or runs its program.'),
  'connections.approve': (jt) => jt('remote.pwa.check.approve', 'Jenny will be able to use these tools.'),
  'terminal.open': (jt) => jt('remote.pwa.check.terminal', 'What you type in the terminal runs on your PC as you. It closes when this check ends.'),
  'git.push': (jt) => jt('remote.pwa.check.push', 'Your commits leave your PC.'),
  'team.member.admit': (jt) => jt('remote.pwa.check.admit', 'This person can then read and write in your team.'),
  'team.member.remove': (jt) => jt('remote.pwa.check.removeMember', 'This person loses the team at once, on every device.'),
  'team.project.delete': (jt) => jt('remote.pwa.check.teamProject', 'Its chats, files, boards and tickets are deleted for everyone.'),
  'team.project.conversation.delete': (jt) => jt('remote.pwa.check.teamChat', 'The chat is deleted for everyone.'),
  'team.project.rules.add': (jt) => jt('remote.pwa.check.rule', 'Jenny will do this again without asking you.'),
  'settings.change': (jt) => jt('remote.pwa.check.setting', 'Jenny will save memories without asking you.'),
});

function whyFor(operation, params, jt) {
  if (params.decision === 'always_allow') return jt('remote.pwa.check.rule', 'Jenny will do this again without asking you.');
  if (params.decision === 'approve_auto' || params.run_mode === 'auto') return jt('remote.pwa.check.auto', 'In Auto, Jenny works in this chat without asking you first.');
  if (Object.hasOwn(WHY, operation)) return WHY[operation](jt);
  if (params.tools) return jt('remote.pwa.check.tools', 'Jenny will be able to use the browser or the mouse and keyboard on your PC.');
  return '';
}

// An open terminal ends with the check that opened it, so there is nothing left to allow: only opening one asks.
const NEVER_ASKED = new Set(['terminal.read', 'terminal.write', 'terminal.resize']);

// `ask(why)` opens the check and resolves true once the PC accepted it.
function createCheckedTransport(base, { ask, jt }) {
  let asking = null;

  function check(why) {
    if (!asking) asking = Promise.resolve(ask(why)).finally(() => { asking = null; });
    return asking;
  }

  async function command(operation, params = {}) {
    try {
      return await base.command(operation, params);
    } catch (error) {
      if (!error || error.reason !== 'check_needed' || NEVER_ASKED.has(operation)) throw error;
      if (!await check(whyFor(operation, params, jt))) throw error;
      return base.command(operation, params);
    }
  }

  return Object.freeze({ ...base, command });
}

module.exports = { createCheckedTransport };
