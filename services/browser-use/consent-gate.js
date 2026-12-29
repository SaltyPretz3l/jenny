'use strict';

const { askMidToolConsent } = require('../tools/mid-tool-consent');

/**
 * The Ask tier for model-driven browsing (roadmap row 114).
 *
 * url-guard.js says what may never be reached. This module says what needs the
 * user's word first: a site they have not named or granted, and an action that
 * looks consequential. Full auto answers on their behalf inside the approval
 * path, so nothing here needs to know about it.
 *
 * The word list is a speed bump, not a boundary. It is English only and a page
 * can label a button anything. The boundaries are the Refuse tier and having
 * no saved sign-ins.
 *
 * One gate lives per chat and holds its grants in memory; forCall() binds it to
 * one tool call's approver and abort signal.
 */

const APPROVAL_SCHEMA_VERSION = 1;
const MAX_LABEL_CHARS = 200;
const MAX_CARD_URL_CHARS = 512;
const MAX_GRANTED_SITES = 256;
const MAX_LOCAL_PORTS = 64;
// Each ownership check starts a program, so a page that tries every port must not start one for each.
const MAX_OWNERSHIP_CHECKS_AT_ONCE = 4;
// Long enough for a slow site to start the navigation the click caused, and to
// redirect within itself before the new address commits.
const LINK_ALLOWANCE_TTL_MS = 10_000;
// A real action label is short. A long link name is usually an article title
// that merely contains a word from the list.
const MAX_WORDS_IN_RISKY_LINK = 4;
const DEFAULT_PORTS = new Set([80, 443]);
// Names for this same computer; what the user said about localhost holds for the number a page calls it by.
const LOCALHOST_ADDRESSES = new Set(['127.0.0.1', '::1']);
const LOCAL_PORT_MENTION = /(?<![a-z0-9.@-])(localhost|127\.0\.0\.1|\[::1\]):([0-9]{1,5})(?![0-9])/giu;
const KEYS_ALLOWED_ON_SECRET_FIELDS = new Set(['Tab', 'Escape']);

const RISKY_ACTION_PATTERN = new RegExp(`\\b(?:${[
  'buy', 'purchase', 'check[ -]?out', 'pay', 'place (?:\\w+ )?order', 'order now',
  'subscribe', 'unsubscribe', 'cancel (?:\\w+ )?(?:subscription|order|membership|account|plan|booking)',
  'delete', 'remove', 'erase', 'destroy',
  'send', 'post', 'publish', 'share', 'submit', 'transfer', 'withdraw',
  'sign[ -]?in', 'log[ -]?in', 'sign[ -]?up', 'register', 'authori[sz]e',
].join('|')})\\b`, 'i');

const PRIVATE_NETWORK_REFUSAL = 'Refused: that address is on a private network.';
const UNRESOLVED_REFUSAL = 'Refused: that host name could not be resolved.';
const REFUSALS = Object.freeze({
  invalid_url: 'Refused: that is not a valid URL.',
  unsupported_scheme: 'Refused: only http and https pages can be opened. Send a full address such as https://example.com.',
  credentialed_url: 'Refused: URLs with an embedded username or password are not allowed.',
  missing_host: 'Refused: that URL has no host.',
  private_address: PRIVATE_NETWORK_REFUSAL,
  resolves_to_private_address: PRIVATE_NETWORK_REFUSAL,
  internal_name: 'Refused: that name looks like a host on an internal network.',
  reserved_port: 'Refused: that local port belongs to Jenny or a model engine.',
  port_used_here: 'Refused: a program on this PC uses that port, and a plain http address could be turned to it. Use the https address of the site.',
  resolver_unavailable: UNRESOLVED_REFUSAL,
  unresolved_host: UNRESOLVED_REFUSAL,
  // Also what a step on such a page answers (browser-use-service.js).
  only_me: 'Refused: the user keeps this local page to themselves. Do not try to open, read or use it another way. '
    + 'If the task needs it, ask them to press "Let Jenny use this page" in the Browser panel.',
  file_input: 'Refused: file upload fields cannot be used.',
  secret_field: 'Refused: password and payment fields are for the user. Ask them to take over the browser and fill it in.',
});
const DEFAULT_REFUSAL = 'Refused: that target is not allowed.';

function refusalMessage(reason) {
  return Object.hasOwn(REFUSALS, reason) ? REFUSALS[reason] : DEFAULT_REFUSAL;
}

function cleanLabel(text) {
  return String(text ?? '').replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL_CHARS);
}

function decision(tier, reason, fields = {}) {
  return { tier, reason, kind: '', host: '', label: '', ...fields };
}

function bareHost(host) {
  const withoutWww = host.startsWith('www.') ? host.slice(4) : host;
  return withoutWww.includes('.') ? withoutWww : host;
}

function hostForDisplay(host) {
  return host.includes(':') ? `[${host}]` : host;
}

/**
 * The identity a grant attaches to, or '' for a refused target. Loopback keeps
 * its port because every port there is a different application.
 */
function siteKey(verdict) {
  if (!verdict?.allowed || !verdict.host) return '';
  return verdict.isLoopback ? `${hostForDisplay(verdict.host)}:${verdict.port}` : bareHost(verdict.host);
}

function escapeForRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hostMentionPattern({ host, port, isLoopback }) {
  const notInsideAName = '(?<![a-z0-9.@-])';
  const hostEnds = '(?![a-z0-9-]|\\.[a-z0-9])';
  if (!isLoopback) return `${notInsideAName}(?:www\\.)?${escapeForRegExp(bareHost(host))}${hostEnds}`;
  const shown = escapeForRegExp(hostForDisplay(host));
  const withPort = `${shown}:${port}(?![0-9])`;
  if (!DEFAULT_PORTS.has(port)) return `${notInsideAName}${withPort}`;
  return `${notInsideAName}(?:${withPort}|${shown}${hostEnds}(?!:[0-9]))`;
}

/** Whether the user's own message spells out exactly this host. */
function namedByUser(verdict, userText) {
  const text = String(userText || '');
  if (!text || !verdict?.allowed || !verdict.host) return false;
  return new RegExp(hostMentionPattern(verdict), 'i').test(text);
}

function looksRisky(label, isAnchor) {
  if (!RISKY_ACTION_PATTERN.test(label)) return false;
  return !isAnchor || label.split(' ').length <= MAX_WORDS_IN_RISKY_LINK;
}

function isSubmitControl(facts) {
  const tag = String(facts?.tag || '').toLowerCase();
  const type = String(facts?.inputType || '').toLowerCase();
  if (tag === 'button') return type === '' || type === 'submit';
  return tag === 'input' && (type === 'submit' || type === 'image');
}

function sendsFormData(facts) {
  const form = facts?.form;
  return Boolean(form?.present) && (form.method === 'post' || form.hasSecretField === true);
}

// A form with no web address (`javascript:`) sends nothing anywhere, so there is no destination to refuse.
function refusesForm(formVerdict) {
  return Boolean(formVerdict) && !formVerdict.allowed && formVerdict.reason !== 'unsupported_scheme';
}

function evaluateNavigate(verdict, { currentKey = '', grants = new Set(), userText = '', ownedServer = false } = {}) {
  if (!verdict?.allowed) return decision('refuse', verdict?.reason || 'invalid_url');
  const key = siteKey(verdict);
  if (key === currentKey) return decision('pass', 'same_site');
  if (grants.has(key)) return decision('pass', 'granted');
  if (namedByUser(verdict, userText)) return decision('pass', 'named_by_user');
  if (ownedServer === true && verdict.isLoopback) return decision('pass', 'owned_server');
  return decision('ask', 'new_site', { kind: 'navigate', host: key, label: key });
}

function evaluateClick(facts, { currentKey = '', linkVerdict = null, destination = null, formVerdict = null, formDestination = null } = {}) {
  if (facts?.isFileInput) return decision('refuse', 'file_input');
  if (linkVerdict && !linkVerdict.allowed) return decision('refuse', linkVerdict.reason);
  const submits = isSubmitControl(facts);
  if (submits && refusesForm(formVerdict)) return decision('refuse', formVerdict.reason);
  // One card per action, and where the link goes matters more than what it is called.
  if (destination?.tier === 'ask') return destination;
  const label = cleanLabel(facts?.name);
  // The card names where the form goes, which can be another site than the page it is on (JB-491).
  const card = { kind: 'click', host: (submits && siteKey(formVerdict)) || currentKey, label };
  if (looksRisky(label, facts?.isAnchor === true)) return decision('ask', 'risky_words', card);
  if (submits && sendsFormData(facts)) return decision('ask', 'form_post', card);
  if (submits && formDestination?.tier === 'ask') return formDestination;
  return decision('pass', linkVerdict ? 'link' : 'plain_click');
}

function evaluateType(facts, { submit = false, currentKey = '', formVerdict = null, formDestination = null } = {}) {
  if (facts?.isFileInput) return decision('refuse', 'file_input');
  if (facts?.isSecret) return decision('refuse', 'secret_field');
  if (!submit) return decision('pass', 'typing');
  if (refusesForm(formVerdict)) return decision('refuse', formVerdict.reason);
  const label = cleanLabel(facts?.name);
  const card = { kind: 'submit', host: siteKey(formVerdict) || currentKey, label };
  if (looksRisky(label, false)) return decision('ask', 'risky_words', card);
  // The label here is one field's name, which says nothing about the form as a whole.
  if (sendsFormData(facts)) return decision('ask', 'form_post', { ...card, label: '' });
  if (formDestination?.tier === 'ask') return formDestination;
  return decision('pass', 'plain_submit');
}

function evaluateSelect(facts) {
  if (facts?.isFileInput) return decision('refuse', 'file_input');
  if (facts?.isSecret) return decision('refuse', 'secret_field');
  return decision('pass', 'selection');
}

function evaluatePress(key, facts, options = {}) {
  if (!facts) return decision('pass', 'nothing_focused');
  if (facts.isSecret && !KEYS_ALLOWED_ON_SECRET_FIELDS.has(key)) return decision('refuse', 'secret_field');
  if (key !== 'Enter' && key !== 'Space') return decision('pass', 'plain_key');
  if (!facts.isEditable) return evaluateClick(facts, options);
  return key === 'Enter' ? evaluateType(facts, { ...options, submit: true }) : decision('pass', 'plain_key');
}

function cardUrl(facts, fallback = '') {
  return String(facts?.href || facts?.form?.action || fallback).slice(0, MAX_CARD_URL_CHARS);
}

function declineMessage(choice) {
  if (choice.kind === 'navigate') return `The user did not allow opening ${choice.host}. Do not try again unless they ask.`;
  return `The user did not allow "${choice.label || 'that action'}". Do not try again unless they ask.`;
}

function askForConsent(choice, { authorize, callId, toolInput, signal }, now) {
  return askMidToolConsent({
    toolName: 'browser',
    callId,
    toolInput,
    authorize,
    signal,
    now,
    messageFields: {
      browser_approval: {
        schema_version: APPROVAL_SCHEMA_VERSION,
        kind: choice.kind,
        reason: choice.reason,
        host: choice.host,
        label: choice.label,
        url: choice.url,
      },
    },
  });
}

/**
 * @param {object} deps
 * @param {ReturnType<import('./url-guard').createUrlGuard>} deps.urlGuard
 * @param {() => string} deps.getCurrentUrl The committed URL of this chat's page.
 * @param {(verdict: object, options?: { signal?: AbortSignal }) => Promise<boolean>|boolean} [deps.isOwnedServer]
 *   Optional async check for loopback ports owned by a live server this chat started.
 * @param {(verdict: object) => boolean} [deps.isLocked] Whether only the owner may use that local page (row 285).
 * @param {() => number} [deps.now]
 */
function createConsentGate({ urlGuard, getCurrentUrl, isOwnedServer = null, isLocked = () => false, now = Date.now }) {
  const grants = new Set();
  // Local ports the user named in this chat or typed by hand: a page may call them, which is less than opening them.
  const localPorts = new Set();
  const ownership = new Map();
  let ownershipChecks = 0;
  let linkAllowance = null;
  let ownedServerAllowance = null;
  let blockedNavigation = null;
  let withheld = null;
  let latestUserText = '';

  const currentKey = () => siteKey(urlGuard.classify(String(getCurrentUrl() || '')));

  // A locked page is a refused address for everything the model does. Only that page may still move within itself.
  function withLock(verdict) {
    if (!verdict.allowed || !isLocked(verdict)) return verdict;
    const here = urlGuard.classify(String(getCurrentUrl() || ''));
    return here.isLoopback && here.port === verdict.port ? verdict : { ...verdict, allowed: false, reason: 'only_me' };
  }
  const checkNavigation = async (url) => withLock(await urlGuard.check(url, { kind: 'navigation' }));

  function grantSite(key) {
    grants.delete(key);
    grants.add(key);
    while (grants.size > MAX_GRANTED_SITES) grants.delete(grants.values().next().value);
  }

  // Every site Jenny may use in this chat except the one showing, which stays allowed however it got there.
  function otherGrantedSites() {
    const here = currentKey();
    return [...grants].filter((key) => key !== here);
  }

  function removeGrant(key) {
    localPorts.delete(String(key ?? ''));
    return grants.delete(String(key ?? ''));
  }

  function noteLocalPort(key) {
    localPorts.delete(key);
    localPorts.add(key);
    while (localPorts.size > MAX_LOCAL_PORTS) localPorts.delete(localPorts.values().next().value);
  }

  function noteOpenedByHand(verdict) {
    if (verdict?.allowed && verdict.isLoopback) noteLocalPort(siteKey(verdict));
  }

  // Answers at once when the answer is known, else a promise. A failed or crowded-out check is a no.
  function ownsLocalPort(verdict) {
    if (typeof isOwnedServer !== 'function') return false;
    const key = siteKey(verdict);
    const known = ownership.get(key);
    if (known && known.expires > now()) return known.answer;
    if (ownershipChecks >= MAX_OWNERSHIP_CHECKS_AT_ONCE) return false;
    ownershipChecks += 1;
    const answer = Promise.resolve()
      .then(() => isOwnedServer(verdict, {}))
      .then((owned) => owned === true, () => false)
      .finally(() => { ownershipChecks -= 1; });
    ownership.delete(key);
    ownership.set(key, { answer, expires: now() + LINK_ALLOWANCE_TTL_MS });
    while (ownership.size > MAX_LOCAL_PORTS) ownership.delete(ownership.keys().next().value);
    return answer;
  }

  /**
   * Whether a local page may call another port of this machine (JB-492). Every port is another application,
   * so it takes the user's word for that port, or a server this chat started. Returns a boolean or a promise of one.
   */
  function allowsLocalRequest(verdict) {
    if (verdict?.allowed !== true || verdict.isLoopback !== true) return false;
    const spellings = LOCALHOST_ADDRESSES.has(verdict.host) ? [verdict, { ...verdict, host: 'localhost' }] : [verdict];
    const allowed = spellings.some((one) => grants.has(siteKey(one)) || localPorts.has(siteKey(one)) || namedByUser(one, latestUserText));
    return allowed || ownsLocalPort(verdict);
  }

  const hasBlockedNavigation = () => blockedNavigation !== null;

  function takeBlockedNavigation() {
    const blocked = blockedNavigation;
    blockedNavigation = null;
    return blocked;
  }

  function takeWithheld() {
    const found = withheld;
    withheld = null;
    return found;
  }

  function noteWithheld(reason) {
    withheld = { reason };
  }

  function noteBlockedNavigation(host, reason) {
    blockedNavigation = { host: String(host || ''), reason };
  }

  function holdsLinkAllowance(key) {
    return Boolean(linkAllowance) && linkAllowance.key === key && linkAllowance.expires > now();
  }

  function holdsOwnedServerAllowance(verdict) {
    if (!ownedServerAllowance || verdict?.isLoopback !== true
      || verdict.port !== ownedServerAllowance.port || ownedServerAllowance.expires <= now()) {
      return false;
    }
    if (verdict.host === ownedServerAllowance.host) return true;
    const verifiedLocalhost = ownedServerAllowance.host === 'localhost'
      || ownedServerAllowance.host.endsWith('.localhost');
    if (!verifiedLocalhost) return false;
    return verdict.host === 'localhost' || verdict.host.endsWith('.localhost')
      || verdict.host === '127.0.0.1' || verdict.host === '::1';
  }

  function isExpectedDestination(verdict) {
    const key = siteKey(verdict);
    return key === currentKey() || grants.has(key) || holdsLinkAllowance(key)
      || holdsOwnedServerAllowance(verdict) || namedByUser(verdict, latestUserText);
  }

  /**
   * For navigations the page starts itself. Synchronous, because `will-navigate`
   * must be prevented before it returns. An allowance survives the first hit so
   * a redirect within the clicked site, before its address commits, still lands.
   */
  function reviewPageNavigation(url) {
    const verdict = withLock(urlGuard.classify(url, { kind: 'navigation' }));
    if (verdict.allowed && isExpectedDestination(verdict)) return { allow: true, host: verdict.host, reason: '' };
    blockedNavigation = { host: verdict.host || '', reason: verdict.allowed ? 'new_site' : verdict.reason };
    return { allow: false, ...blockedNavigation };
  }

  function forCall({ authorize, callId, toolInput, signal, userText = '' } = {}) {
    latestUserText = String(userText || '');
    for (const [, host, port] of latestUserText.matchAll(LOCAL_PORT_MENTION)) noteLocalPort(`${host.toLowerCase()}:${Number(port)}`);
    ownership.clear(); // a server may have started or stopped since the last step
    const call = { authorize, callId, toolInput, signal };

    function cancelled(extra = {}) {
      return { proceed: false, status: 'cancelled', message: 'The user stopped this.', ...extra };
    }

    async function settle(choice, url) {
      if (signal?.aborted) return cancelled();
      if (choice.tier === 'pass') return { proceed: true };
      if (choice.tier === 'refuse') return { proceed: false, status: 'refused', message: refusalMessage(choice.reason) };
      const { allowed, unanswerable, waitedMs } = await askForConsent({ ...choice, url }, call, now);
      if (unanswerable) {
        return { proceed: false, status: 'needs_user', message: 'This needs the user\'s approval and no one can answer here, so it was not done.' };
      }
      if (signal?.aborted) return cancelled({ humanWaitMs: waitedMs });
      if (!allowed) return { proceed: false, status: 'declined', message: declineMessage(choice), humanWaitMs: waitedMs };
      return { proceed: true, humanWaitMs: waitedMs };
    }

    // Whether a destination may open without a question. A local address may also be a server this chat started.
    async function chooseDestination(verdict) {
      const judge = (ownedServer) => evaluateNavigate(verdict, { currentKey: currentKey(), grants, userText: latestUserText, ownedServer });
      const choice = judge(false);
      if (choice.tier !== 'ask' || !verdict.isLoopback || typeof isOwnedServer !== 'function') return choice;
      try {
        return judge((await isOwnedServer(verdict, { signal })) === true);
      } catch (_error) {
        return choice; // fail closed: fall back to asking
      }
    }

    function noteDestination(choice, verdict, answer) {
      if (!answer.proceed) return;
      if (choice.tier === 'ask') grantSite(choice.host);
      if (choice.reason === 'owned_server') {
        ownedServerAllowance = { host: verdict.host, port: verdict.port, expires: now() + LINK_ALLOWANCE_TTL_MS };
      }
    }

    // A link to this machine is judged like a navigate, because every port there is another application (JB-432).
    async function linkFor(facts) {
      const linkVerdict = facts?.isAnchor && facts.href ? await checkNavigation(facts.href) : null;
      const destination = linkVerdict?.allowed && linkVerdict.isLoopback ? await chooseDestination(linkVerdict) : null;
      return { linkVerdict, destination };
    }

    function noteLink({ linkVerdict, destination }, answer) {
      if (destination) noteDestination(destination, linkVerdict, answer);
      noteLinkAllowance(linkVerdict, answer);
    }

    function noteLinkAllowance(linkVerdict, answer) {
      if (answer.proceed && linkVerdict?.allowed) {
        linkAllowance = { key: siteKey(linkVerdict), expires: now() + LINK_ALLOWANCE_TTL_MS };
      }
    }

    // Only an action that sends the form is about where the form goes (JB-491). A local one is judged like a link.
    async function formFor(facts, submits) {
      const formVerdict = submits && facts?.form?.present && facts.form.action
        ? await checkNavigation(facts.form.action) : null;
      const formDestination = formVerdict?.allowed && formVerdict.isLoopback ? await chooseDestination(formVerdict) : null;
      return { formVerdict, formDestination };
    }

    // The user approved sending this form, so the page it posts to may load.
    function noteForm(choice, { formVerdict, formDestination }, answer) {
      if (formDestination && (choice === formDestination || formDestination.tier === 'pass')) noteDestination(formDestination, formVerdict, answer);
      if (choice.tier === 'ask') noteLinkAllowance(formVerdict, answer);
    }

    return {
      async beforeNavigate(url) {
        ownedServerAllowance = null;
        const verdict = await checkNavigation(url);
        const choice = await chooseDestination(verdict);
        const answer = await settle(choice, String(url).slice(0, MAX_CARD_URL_CHARS));
        noteDestination(choice, verdict, answer);
        return answer;
      },
      async beforeClick(facts) {
        const link = await linkFor(facts);
        const form = await formFor(facts, isSubmitControl(facts));
        const choice = evaluateClick(facts, { ...link, ...form, currentKey: currentKey() });
        const answer = await settle(choice, cardUrl(facts));
        noteLink(link, answer);
        noteForm(choice, form, answer);
        return answer;
      },
      async beforeType(facts, { submit = false } = {}) {
        const form = await formFor(facts, submit);
        const choice = evaluateType(facts, { ...form, submit, currentKey: currentKey() });
        const answer = await settle(choice, cardUrl(facts));
        noteForm(choice, form, answer);
        return answer;
      },
      async beforeSelect(facts) {
        return settle(evaluateSelect(facts), '');
      },
      async beforePress(key, facts) {
        const activates = key === 'Enter' || key === 'Space';
        // A key pressed while editing inside a link types there; it does not follow the link.
        const link = await linkFor(activates && !facts?.isEditable ? facts : null);
        const form = await formFor(facts, facts?.isEditable ? key === 'Enter' : activates && isSubmitControl(facts));
        const choice = evaluatePress(key, facts, { ...link, ...form, currentKey: currentKey() });
        const answer = await settle(choice, cardUrl(facts));
        noteLink(link, answer);
        noteForm(choice, form, answer);
        return answer;
      },
      takeBlockedNavigation,
      hasBlockedNavigation,
      takeWithheld,
    };
  }

  return {
    allowsLocalRequest, forCall, noteBlockedNavigation, noteOpenedByHand, noteWithheld, otherGrantedSites, removeGrant, reviewPageNavigation, takeBlockedNavigation, takeWithheld,
  };
}

module.exports = {
  cleanLabel,
  createConsentGate,
  evaluateClick,
  evaluateNavigate,
  evaluatePress,
  evaluateSelect,
  evaluateType,
  namedByUser,
  refusalMessage,
  siteKey,
};
