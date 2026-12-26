'use strict';

// "Latest": the pill that shows while a conversation is scrolled away from its newest line. One for the chat room, the
// team rooms and the side threads. It also owns the question they all ask: is the reader at the bottom?
const { el, button } = require('../remote-dom');
const { icon } = require('../remote-icons');
const { animate, reducedMotion } = require('../remote-motion');

const NEAR_BOTTOM_PX = 80;

function nearBottom(body) {
  return body.scrollHeight - body.scrollTop - body.clientHeight < NEAR_BOTTOM_PX;
}

// createJumpPill(doc, jt, body, onJump) returns { node, sync, toEnd }. Put `node` in the positioned box around `body`,
// call sync() after a scroll or a change of content, and toEnd() to follow the newest line without an animation.
function createJumpPill(doc, jt, body, onJump = () => {}) {
  const node = button(doc, {
    id: 'jump-latest',
    plain: true,
    className: 'rp-jump',
    ariaLabel: jt('remote.pwa.chat.jumpLatest', 'Jump to latest'),
    children: [icon(doc, 'arrowDown'), el(doc, 'span', { text: jt('remote.pwa.chat.latest', 'Latest') })],
  });
  node.hidden = true;
  let wanted = false;
  let move = null;
  const away = { opacity: 0, transform: 'translateY(12px) scale(0.96)' };
  const here = { opacity: 1, transform: 'none' };

  function sync() {
    const show = body.scrollHeight - body.clientHeight > NEAR_BOTTOM_PX && !nearBottom(body);
    if (show === wanted) return;
    wanted = show;
    if (move) move.finish();
    if (show) {
      node.hidden = false;
      move = animate(node, [away, here], { duration: 'regular' });
    } else {
      move = animate(node, [here, away], { duration: 'fast', ease: 'standard' }, () => { if (!wanted) node.hidden = true; });
    }
  }

  function toEnd() {
    body.scrollTop = body.scrollHeight;
    sync();
  }

  node.addEventListener('click', () => {
    onJump();
    if (typeof body.scrollTo === 'function' && !reducedMotion(doc)) body.scrollTo({ top: body.scrollHeight, behavior: 'smooth' });
    else toEnd();
  });

  return { node, sync, toEnd };
}

module.exports = { createJumpPill, nearBottom };
