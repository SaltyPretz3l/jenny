'use strict';

/**
 * What a chat's browser still holds of the local pages only the owner may use (row 285).
 *
 * Cookies know no port: a sign-in on one local page goes along to every other local port in the same browser, where
 * the page may be one Jenny works on (JB-621). And a local page can show or call another one, so letting Jenny into
 * the first would show her the second (JB-626). This remembers which ports are involved; page-host asks.
 */

const { classifyUrl } = require('./url-guard');

const isLocalHost = (domain) => classifyUrl(`http://${domain}/`).isLoopback === true;

function createLockedReach({ cookies, isLocked }) {
  const visited = new Map(); // port -> verdict, for as long as its cookies may be here
  const calledByPage = new Map(); // the other ports the page showing has called or framed: one may be locked later (JB-652)
  let signingOut = null;

  const anyLocked = (ports) => [...ports.values()].some(isLocked);

  async function removeLocalCookies() {
    const found = (await cookies.get({})).map((cookie) => ({ ...cookie, host: String(cookie.domain || '').replace(/^\./u, '') }));
    await Promise.all(found.filter(({ host }) => isLocalHost(host))
      .map(({ host, name, path, secure }) => cookies.remove(`http${secure ? 's' : ''}://${host}${path || '/'}`, name)));
  }

  // The owner signs in again on their own page. A failure is thrown, so the request waiting for this is refused.
  function signOut() {
    const before = [...visited];
    visited.clear();
    signingOut = removeLocalCookies()
      .catch((error) => {
        for (const [port, verdict] of before) visited.set(port, verdict);
        throw error;
      })
      .finally(() => { signingOut = null; });
    return signingOut;
  }

  /**
   * A request to a local port is about to go out; `page` is what the browser shows. Answers true, or a promise of it
   * when the sign-ins of the owner's own pages have to go first.
   */
  function beforeRequest(verdict, { kind, page }) {
    const forOwner = isLocked(verdict) || (kind !== 'navigation' && isLocked(page));
    const wait = forOwner ? null : signingOut || (anyLocked(visited) ? signOut() : null);
    visited.set(verdict.port, verdict);
    if (kind !== 'navigation' && page.port !== verdict.port) calledByPage.set(verdict.port, verdict);
    return wait ? wait.then(() => true) : true;
  }

  return {
    beforeRequest,
    navigated: () => calledByPage.clear(),
    /** Whether the page showing has parts of another local page that is still the owner's alone. */
    showsLocked: () => anyLocked(calledByPage),
  };
}

module.exports = { createLockedReach };
