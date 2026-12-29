/**
 * renderer/frames/html-artifact-frame-source-pick.js: links a pointed-at element to the source of its page, for the
 * workspace preview (row 284). `initSourcePick` is inlined into the frame with Function.prototype.toString() and must
 * stay self-contained; what it answers is untrusted IDs, which the parent's source map resolves.
 * `sanitizePickCssRules` runs in the parent. Loaded with the workspace scripts, not at boot.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererHtmlArtifactFrameSourcePick = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const PICK_CONDITIONS = new Set(['media', 'supports', 'container']);

  function initSourcePick(cssRules) {
    // The elements that the page's own HTML made, by token. A script can copy a token, so only the first element that
    // the parser put in with it counts, and nothing that came after the page had loaded (JB-700).
    var stamped = Object.create(null);

    function noteStamp(el) {
      var id = el && el.nodeType === 1 ? el.getAttribute('data-jenny-el') : '';
      if (id && !stamped[id]) {
        stamped[id] = el;
      }
    }

    function srcIdOf(el) {
      var id = el && typeof el.getAttribute === 'function' ? el.getAttribute('data-jenny-el') : '';
      return id && stamped[id] === el ? id.slice(0, 48) : '';
    }

    function watchStamps() {
      Array.prototype.forEach.call(document.querySelectorAll('[data-jenny-el]'), noteStamp);
      if (document.readyState !== 'loading' || typeof MutationObserver !== 'function') {
        return;
      }
      // The parser puts elements in one by one; what comes inside another was put there by a script.
      var note = function (records) {
        records.forEach(function (record) {
          Array.prototype.forEach.call(record.addedNodes, noteStamp);
        });
      };
      var observer = new MutationObserver(note);
      observer.observe(document, { childList: true, subtree: true });
      document.addEventListener('DOMContentLoaded', function () {
        note(observer.takeRecords());
        // The page's own `<body>` adds no element here: its attributes go to the body that is there already.
        noteStamp(document.body);
        observer.disconnect();
      });
    }

    // No API answers for a container query, so a style of our own asks it about this one element.
    function containersMatch(el, queries) {
      var probe = document.createElement('style');
      probe.textContent = queries.map(function (query) { return '@container ' + query + '{'; }).join('')
        + '[data-jenny-probe]{--jenny-probe:1}' + queries.map(function () { return '}'; }).join('');
      el.setAttribute('data-jenny-probe', '');
      document.head.appendChild(probe);
      try {
        return window.getComputedStyle(el).getPropertyValue('--jenny-probe').trim() === '1';
      } finally {
        probe.remove();
        el.removeAttribute('data-jenny-probe');
      }
    }

    function ruleApplies(rule, el) {
      var owner = rule.sheet ? stamped[rule.sheet] : null;
      if (owner && (!owner.isConnected || !owner.sheet || owner.sheet.disabled)) {
        return false;
      }
      var when = Array.isArray(rule.when) ? rule.when : [];
      var containers = [];
      for (var i = 0; i < when.length; i += 1) {
        var kind = when[i][0];
        var query = when[i][1];
        if (kind === 'container') {
          containers.push(query);
        } else if (kind === 'media' ? typeof window.matchMedia === 'function' && !window.matchMedia(query).matches
          : window.CSS && typeof window.CSS.supports === 'function' && !window.CSS.supports(query)) {
          return false;
        }
      }
      return el.matches(rule.sel) && (!containers.length || containersMatch(el, containers));
    }

    function specificityFor(rule, el) {
      var alts = Array.isArray(rule.alts) ? rule.alts : [];
      var most = -1;
      for (var i = 0; i < alts.length; i += 1) {
        if (alts[i][1] > most && el.matches(alts[i][0])) {
          most = alts[i][1];
        }
      }
      return most < 0 ? rule.spec || 0 : most;
    }

    // The cascade's order, winners first: `!important`, layer, specificity, then the later rule. What is in no layer wins
    // over every layer, and among important rules the layers count the other way round.
    function byCascade(a, b) {
      if (a.important !== b.important) {
        return a.important ? -1 : 1;
      }
      if (a.layer !== b.layer) {
        return (a.layer > b.layer) === a.important ? 1 : -1;
      }
      return b.spec - a.spec || b.at - a.at;
    }

    function matchCssRules(el) {
      var list = Array.isArray(cssRules) ? cssRules : [];
      var matched = [];
      for (var i = 0; i < list.length; i += 1) {
        var rule = list[i];
        if (!rule || typeof rule.id !== 'string' || typeof rule.sel !== 'string') {
          continue;
        }
        try {
          if (ruleApplies(rule, el)) {
            matched.push({ id: rule.id, at: i, spec: specificityFor(rule, el), layer: rule.layer || Infinity, important: rule.important === true });
          }
        } catch (_err) {
          /* ignore non-standard or unsupported selector */
        }
      }
      return matched.sort(byCascade).slice(0, 20).map(function (rule) { return rule.id; });
    }

    function nearestContainerSrcId(el) {
      var cur = el && el.parentElement;
      while (cur && cur !== document.documentElement) {
        var cid = srcIdOf(cur);
        if (cid) {
          return cid;
        }
        cur = cur.parentElement;
      }
      return '';
    }

    watchStamps();
    return function linkPick(el) {
      var srcId = srcIdOf(el);
      if (!srcId) {
        var container = nearestContainerSrcId(el);
        return container ? { containerSrcId: container } : {};
      }
      var ids = matchCssRules(el);
      return ids.length ? { srcId: srcId, cssRuleIds: ids } : { srcId: srcId };
    };
  }

  // CSS text for the frame, whole or not at all: cut short it would mean something else.
  function pickCss(value) {
    const text = typeof value === 'string' ? value.trim() : '';
    return text.length <= 1000 && !/<\/script/i.test(text) ? text : '';
  }

  const pickRank = (value) => (Number.isSafeInteger(value) && value > 0 ? value : 0);

  const pickId = (value) => (typeof value === 'string' && /^[\w-]{1,48}$/.test(value) ? value : '');

  function sanitizePickCssRules(rules) {
    if (!Array.isArray(rules) || !rules.length) return [];
    const out = [];
    for (let i = 0; i < rules.length && out.length < 600; i += 1) {
      const r = rules[i];
      const id = pickId(r && r.id);
      const sel = pickCss(r?.sel);
      const when = (Array.isArray(r?.when) ? r.when : []).map((item) => [item?.[0], pickCss(item?.[1])]);
      // A rule whose condition cannot be passed on is left out: it would look as if it always applied.
      if (!id || !sel || when.some(([kind, text]) => !PICK_CONDITIONS.has(kind) || !text)) continue;
      const alts = (Array.isArray(r.alts) ? r.alts : []).map((item) => [pickCss(item?.[0]), pickRank(item?.[1])]).filter(([text]) => text);
      const sheet = pickId(r.sheet);
      out.push({
        id, sel, spec: pickRank(r.spec),
        ...(alts.length ? { alts } : {}),
        ...(when.length ? { when } : {}),
        ...(pickRank(r.layer) ? { layer: pickRank(r.layer) } : {}),
        ...(r.important === true ? { important: true } : {}),
        ...(sheet ? { sheet } : {}),
      });
    }
    return out;
  }

  return { initSourcePick, sanitizePickCssRules };
});
