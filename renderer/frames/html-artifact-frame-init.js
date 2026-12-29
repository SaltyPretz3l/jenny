/**
 * renderer/frames/html-artifact-frame-init.js — height/error/pick relay for
 * sandboxed HTML preview frames (staged jenny-artifact://, CSP default-src 'none').
 * Inlined via Function.prototype.toString(): must stay self-contained (no outer
 * closure). Registers NO message listener (no parent->frame command surface);
 * options.pick is compiled at build time and posts bounded untrusted text/IDs.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererHtmlArtifactFrameInit = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // `linkPick(el)`: what html-artifact-frame-source-pick.js adds to a pick, only where a source map came with the page.
  function initHtmlArtifactFrame(requestId, options, linkPick) {
    var settled = false;
    var resizeObserver = null;
    var restoreY = options && typeof options.restoreScrollY === 'number' && options.restoreScrollY > 0
      ? options.restoreScrollY : 0;
    var restoredAt = 0;
    var userScrolled = false;
    var scrollTimer = 0;
    var latestY = 0;

    function postToParent(payload) {
      try {
        window.parent.postMessage(payload, '*');
      } catch (_error) {
        /* parent unreachable — nothing useful to do inside the sandbox */
      }
    }

    function measureHeight() {
      var doc = document;
      return Math.max(
        Math.ceil((doc.documentElement && doc.documentElement.scrollHeight) || 0),
        Math.ceil((doc.body && doc.body.scrollHeight) || 0),
        60
      );
    }

    function postHeight() {
      postToParent({ type: 'height', requestId: requestId, height: measureHeight() });
    }

    function observeHeight() {
      if (typeof ResizeObserver !== 'function' || !document.body) {
        return;
      }
      resizeObserver = new ResizeObserver(postHeight);
      resizeObserver.observe(document.body);
      if (document.documentElement) {
        resizeObserver.observe(document.documentElement);
      }
    }

    function currentY() {
      return Math.round(window.scrollY || window.pageYOffset || 0);
    }

    function flushScroll() {
      scrollTimer = 0;
      postToParent({ type: 'scroll', requestId: requestId, y: latestY });
    }

    function settleRendered() {
      if (settled) {
        return;
      }
      settled = true;
      observeHeight();
      if (restoreY) {
        window.scrollTo(0, restoreY);
        restoredAt = currentY();
      }
      postToParent({
        type: 'rendered',
        requestId: requestId,
        ok: true,
        height: measureHeight(),
      });
      window.addEventListener('scroll', function () {
        latestY = currentY();
        if (restoreY && latestY !== restoredAt) {
          userScrolled = true;
        }
        if (!scrollTimer) {
          scrollTimer = setTimeout(flushScroll, 120);
        }
      }, { passive: true });
    }

    function settleError(message) {
      if (settled) {
        return;
      }
      settled = true;
      postToParent({
        type: 'error',
        requestId: requestId,
        ok: false,
        error: String(message || 'Artifact script error.'),
      });
    }

    function cutText(value, max) {
      return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
    }

    // "a.btn in section.hero": the element and its nearest ancestor that has an id or a class.
    function nameOf(el) {
      var name = el.localName || 'element';
      if (el.id) {
        return name + '#' + el.id;
      }
      var classes = typeof el.className === 'string' ? el.className.trim().split(/\s+/)[0] : '';
      return classes ? name + '.' + classes : name;
    }

    function describePick(el) {
      var parent = el.parentElement;
      while (parent && parent !== document.body && !parent.id && !(typeof parent.className === 'string' && parent.className.trim())) {
        parent = parent.parentElement;
      }
      var words = el.getAttribute('aria-label') || el.getAttribute('alt') || el.getAttribute('placeholder') || el.innerText || el.textContent;
      var out = {
        type: 'pick',
        requestId: requestId,
        element: cutText(nameOf(el), 80),
        inside: parent && parent !== document.body && parent !== document.documentElement ? cutText(nameOf(parent), 80) : '',
        text: cutText(words, 80),
      };
      return typeof linkPick === 'function' ? Object.assign(out, linkPick(el)) : out;
    }

    function installPick() {
      var box = document.createElement('div');
      var style = document.createElement('style');
      style.textContent = '*{cursor:crosshair !important}';
      box.setAttribute('style', 'position:fixed;z-index:2147483647;pointer-events:none;display:none;box-sizing:border-box;'
        + 'border:2px solid #2f7cf6;background:rgba(47,124,246,.12);border-radius:3px;margin:0;padding:0');
      function targetOf(event) {
        var el = event.target;
        return el && el.nodeType === 1 && el !== document.documentElement ? el : document.body;
      }
      function outline(event) {
        var rect = targetOf(event).getBoundingClientRect();
        box.style.display = 'block';
        box.style.left = rect.left + 'px';
        box.style.top = rect.top + 'px';
        box.style.width = rect.width + 'px';
        box.style.height = rect.height + 'px';
      }
      function swallow(event) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      function place() {
        document.head.appendChild(style);
        document.documentElement.appendChild(box);
      }
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', place);
      } else {
        place();
      }
      ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'dblclick', 'submit', 'auxclick'].forEach(function (type) {
        window.addEventListener(type, swallow, true);
      });
      window.addEventListener('mouseover', outline, true);
      window.addEventListener('focusin', outline, true);
      window.addEventListener('scroll', function () { box.style.display = 'none'; }, true);
      window.addEventListener('click', function (event) {
        swallow(event);
        postToParent(describePick(targetOf(event)));
      }, true);
      window.addEventListener('keydown', function (event) {
        if (event.key === 'Escape') {
          swallow(event);
          postToParent({ type: 'pick-cancel', requestId: requestId });
        }
      }, true);
    }

    if (options && options.pick === true) {
      installPick();
    }

    window.addEventListener('error', function (event) {
      settleError((event && event.message) || 'Artifact script error.');
    });
    window.addEventListener('unhandledrejection', function (event) {
      var reason = event && event.reason;
      settleError((reason && reason.message) || 'Artifact promise rejection.');
    });
    document.addEventListener('click', function (event) {
      if (event.defaultPrevented) {
        return;
      }
      var target = event.target;
      var link = target && typeof target.closest === 'function' ? target.closest('a,area') : null;
      var href = link && (link.getAttribute('href') || link.getAttribute('xlink:href'));
      if (!href || /^\s*(?:#|javascript:)/i.test(href)) {
        return;
      }
      event.preventDefault();
      postToParent({ type: 'link-blocked', requestId: requestId });
    });
    if (restoreY) {
      window.addEventListener('load', function () {
        if (!userScrolled) {
          window.scrollTo(0, restoreY);
        }
      });
    }
    window.addEventListener('beforeunload', function () {
      clearTimeout(scrollTimer);
      scrollTimer = 0;
      if (resizeObserver) {
        resizeObserver.disconnect();
        resizeObserver = null;
      }
    });

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', settleRendered);
    } else {
      settleRendered();
    }
  }

  return { initHtmlArtifactFrame };
});
