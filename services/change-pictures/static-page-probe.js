'use strict';

/**
 * Is a loaded page still, so its picture can be taken after a short wait?
 *
 * A page with no running animation and nothing still loading needs one short
 * settle and one confirm look. Anything else, and any failure to ask, keeps the
 * full budget. The answer only shortens a wait; it is never used as a path, a
 * command or markup.
 */

// A static page is looked at after this settle, then once more after this wait.
const STATIC_SETTLE_MS = 120;
const STATIC_STILL_MS = 120;
// The probe is a quick read of the page; a page too busy to answer is not static.
const STATIC_PROBE_TIMEOUT_MS = 250;

// Runs in the page as the body of an async function and answers true or false.
const STATIC_PAGE_PROBE_SCRIPT = `
  if (typeof document.getAnimations !== 'function') return false;
  if (document.getAnimations().length !== 0) return false;
  if (document.readyState !== 'complete') return false;
  // A page that has drawn nothing yet (a script renders it later) is not still.
  if (!document.body || (document.body.childElementCount === 0 && !document.body.textContent.trim())) return false;
  if (Array.from(document.images).some((image) => !image.complete)) return false;
  if (document.fonts && document.fonts.status === 'loading') return false;
  return true;
`;

async function pageIsStatic(browserSessionService, sessionId) {
  try {
    const answer = await browserSessionService.eval?.(sessionId, {
      script: STATIC_PAGE_PROBE_SCRIPT,
      timeout_ms: STATIC_PROBE_TIMEOUT_MS,
    });
    return answer?.status === 'evaluated' && answer.result === true;
  } catch (_) {
    return false;
  }
}

module.exports = {
  STATIC_PAGE_PROBE_SCRIPT,
  STATIC_PROBE_TIMEOUT_MS,
  STATIC_SETTLE_MS,
  STATIC_STILL_MS,
  pageIsStatic,
};
