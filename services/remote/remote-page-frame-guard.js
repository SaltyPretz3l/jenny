'use strict';

// JB-722: on the phone, a made page runs in the phone's own browser (no Electron preload).
// `default-src 'none'` stops external frame URLs and `<object>`/`<embed>`, but `about:blank` and `srcdoc`
// frames still inherit the parent and expose fresh `RTCPeerConnection` constructors.
// This module closes both static markup and dynamic DOM frame creation while keeping normal pages untouched.

const BLOCKED_TAG_QUICK_RE = /<\s*\/?\s*(?:iframe|frame|frameset|fencedframe|portal)(?=[\t\n\f\r />]|$)/i;

// Standalone (no outer closures, no literal HTML comment/close-tag sequences) so the exact same scanner runs
// both on the host and inside the injected <script> guard without tripping HTML script-data parsing states.
// Optional `ops` hands in captured JS intrinsics so page scripts cannot tamper with String/RegExp prototypes.
function neutralizeFrameTags(html, ops) {
  const fnCall = ops ? ops.call : Function.prototype.call;
  const sIndexOf = ops ? ops.indexOf : String.prototype.indexOf;
  const sStartsWith = ops ? ops.startsWith : String.prototype.startsWith;
  const sSlice = ops ? ops.slice : String.prototype.slice;
  const sLower = ops ? ops.toLowerCase : String.prototype.toLowerCase;
  const sCodeAt = ops ? ops.charCodeAt : String.prototype.charCodeAt;
  const rTest = ops ? ops.test : RegExp.prototype.test;
  const toStr = ops ? ops.String : String;
  const text = toStr(html);
  const blocked = /^(?:iframe|frame|frameset|fencedframe|portal)$/i;
  const rawtext = /^(?:script|style|textarea|title|xmp|noembed|noframes|noscript)$/i;
  const openComment = '<' + '!--';
  const shortCommentA = '<' + '!-->';
  const shortCommentB = '<' + '!--->';
  const closeCommentA = '--' + '>';
  const closeCommentB = '--!' + '>';
  const closeTagOpen = '<' + '/';
  const len = text.length;
  let out = '';
  let last = 0;
  let i = 0;
  let foreignDepth = 0;
  const isSpace = (c) => c === 32 || c === 9 || c === 10 || c === 12 || c === 13;
  const isEndChar = (c) => isSpace(c) || c === 47 || c === 62;
  const isAlpha = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
  const isNameChar = (c) => isAlpha(c) || (c >= 48 && c <= 57) || c === 45;
  // HTML5 tag attribute scanner: only opens quoted values after `=` (before-attribute-value state);
  // closing tags scan straight to `>` with no quote state.
  const skipTagEnd = (pos, isClosing) => {
    let p = pos;
    if (isClosing) {
      const gt = fnCall.call(sIndexOf, text, '>', p);
      return gt < 0 ? len : gt + 1;
    }
    // state: 0 = tag/attr name, 1 = before attr value (after `=`), 2 = unquoted attr value
    let state = 0;
    let quote = 0;
    while (p < len) {
      const ch = fnCall.call(sCodeAt, text, p);
      if (quote) {
        if (ch === quote) { quote = 0; state = 0; }
      } else if (ch === 62) {
        return p + 1;
      } else if (state === 0) {
        if (ch === 61) state = 1;
      } else if (state === 1) {
        if (isSpace(ch)) {
          // stay in before-attr-value state
        } else if (ch === 34 || ch === 39) {
          quote = ch;
        } else {
          state = 2;
        }
      } else if (isSpace(ch)) {
        state = 0;
      }
      p += 1;
    }
    return len;
  };
  const isSelfClosing = (afterPos) => {
    let p = afterPos - 2;
    while (p >= 0 && isSpace(fnCall.call(sCodeAt, text, p))) p -= 1;
    return p >= 0 && fnCall.call(sCodeAt, text, p) === 47;
  };
  while (i < len) {
    const lt = fnCall.call(sIndexOf, text, '<', i);
    if (lt < 0) break;
    i = lt + 1;
    if (i >= len) break;
    const next = fnCall.call(sCodeAt, text, i);
    if (next === 33) {
      if (fnCall.call(sStartsWith, text, openComment, lt)) {
        if (fnCall.call(sStartsWith, text, shortCommentA, lt)) { i = lt + 5; continue; }
        if (fnCall.call(sStartsWith, text, shortCommentB, lt)) { i = lt + 6; continue; }
        const endA = fnCall.call(sIndexOf, text, closeCommentA, lt + 4);
        const endB = fnCall.call(sIndexOf, text, closeCommentB, lt + 4);
        if (endA < 0 && endB < 0) break;
        if (endA >= 0 && (endB < 0 || endA < endB)) i = endA + 3;
        else i = endB + 4;
        continue;
      }
      const close = fnCall.call(sIndexOf, text, '>', i);
      i = close < 0 ? len : close + 1;
      continue;
    }
    if (next === 63) {
      const close = fnCall.call(sIndexOf, text, '>', i);
      i = close < 0 ? len : close + 1;
      continue;
    }
    let closing = false;
    if (next === 47) {
      closing = true;
      i += 1;
    }
    if (i >= len || !isAlpha(fnCall.call(sCodeAt, text, i))) continue;
    const nameStart = i;
    while (i < len && isNameChar(fnCall.call(sCodeAt, text, i))) i += 1;
    const nameEnd = i;
    if (nameEnd < len && !isEndChar(fnCall.call(sCodeAt, text, nameEnd))) continue;
    const tag = fnCall.call(sSlice, text, nameStart, nameEnd);
    const lower = fnCall.call(sLower, tag);
    const afterTag = skipTagEnd(nameEnd, closing);
    if (fnCall.call(rTest, blocked, tag)) {
      out += fnCall.call(sSlice, text, last, nameStart) + 'jenny-blocked-frame';
      last = nameEnd;
      i = afterTag;
      continue;
    }
    if (lower === 'svg' || lower === 'math') {
      if (closing) {
        if (foreignDepth > 0) foreignDepth -= 1;
      } else if (!isSelfClosing(afterTag)) {
        foreignDepth += 1;
      }
      i = afterTag;
      continue;
    }
    // Foreign content (<svg>/<math>) stays in HTML5 DATA state; never enter rawtext/plaintext skipping inside it.
    if (foreignDepth === 0 && !closing && lower === 'plaintext') break;
    if (foreignDepth === 0 && !closing && fnCall.call(rTest, rawtext, tag)) {
      let scan = afterTag;
      while (scan < len) {
        const closeAt = fnCall.call(sIndexOf, text, closeTagOpen, scan);
        if (closeAt < 0) { scan = len; break; }
        const cStart = closeAt + 2;
        const cEnd = cStart + lower.length;
        if (cEnd <= len && fnCall.call(sLower, fnCall.call(sSlice, text, cStart, cEnd)) === lower
          && (cEnd === len || isEndChar(fnCall.call(sCodeAt, text, cEnd)))) {
          scan = skipTagEnd(cEnd, true);
          break;
        }
        scan = closeAt + 2;
      }
      i = scan;
      continue;
    }
    i = afterTag;
  }
  return last === 0 ? text : out + fnCall.call(sSlice, text, last);
}

function hasBlockedFrameTag(html) {
  return BLOCKED_TAG_QUICK_RE.test(html);
}

function phoneFrameGuardInit(neutralize) {
  const g = globalThis;
  const def = Object.defineProperty;
  const descOf = Object.getOwnPropertyDescriptor;
  const call = Function.prototype.call;
  const apply = Function.prototype.apply;
  const reTest = RegExp.prototype.test;
  const strOf = String;
  const ops = {
    call,
    String: strOf,
    test: reTest,
    indexOf: String.prototype.indexOf,
    startsWith: String.prototype.startsWith,
    slice: String.prototype.slice,
    toLowerCase: String.prototype.toLowerCase,
    charCodeAt: String.prototype.charCodeAt,
  };
  const safeNeutralize = (val) => neutralize(val, ops);
  const blockedRe = /^(?:iframe|frame|frameset|fencedframe|portal)$/i;
  const blockedAttrRe = /^(?:srcdoc|src)$/i;
  const blockedSel = 'iframe,frame,frameset,fencedframe,portal';
  const Doc = g.Document;
  const Nd = g.Node;
  const El = g.Element;
  const Frag = g.DocumentFragment;
  const CharData = g.CharacterData;
  const Tmpl = g.HTMLTemplateElement;
  const SR = g.ShadowRoot;
  const Rng = g.Range;
  const DP = g.DOMParser;
  const MO = g.MutationObserver;
  const createEl = Doc && Doc.prototype.createElement;
  const removeChild = Nd && Nd.prototype.removeChild;
  const qsa = El && El.prototype.querySelectorAll;
  const docQsa = Doc && Doc.prototype.querySelectorAll;
  const fragQsa = Frag && Frag.prototype.querySelectorAll;
  const nodeTypeGet = Nd ? descOf(Nd.prototype, 'nodeType')?.get : null;
  const parentNodeGet = Nd ? descOf(Nd.prototype, 'parentNode')?.get : null;
  const ownerDocGet = Nd ? descOf(Nd.prototype, 'ownerDocument')?.get : null;
  const localNameGet = El ? descOf(El.prototype, 'localName')?.get : null;
  const tagNameGet = El ? descOf(El.prototype, 'tagName')?.get : null;
  const tmplContent = Tmpl ? descOf(Tmpl.prototype, 'content')?.get : null;
  const shadowRootGet = El ? descOf(El.prototype, 'shadowRoot')?.get : null;

  const getNodeType = (node) => {
    try { return nodeTypeGet ? call.call(nodeTypeGet, node) : node.nodeType; } catch { return 0; }
  };
  const getParent = (node) => {
    try { return parentNodeGet ? call.call(parentNodeGet, node) : node.parentNode; } catch { return null; }
  };
  const getOwnerDoc = (node) => {
    try { return (ownerDocGet ? call.call(ownerDocGet, node) : node.ownerDocument) || g.document; } catch { return g.document; }
  };
  const getLocalName = (node) => {
    try { return strOf((localNameGet ? call.call(localNameGet, node) : node.localName) || ''); } catch { return ''; }
  };
  const getTagName = (node) => {
    try { return strOf((tagNameGet ? call.call(tagNameGet, node) : node.tagName) || ''); } catch { return ''; }
  };

  ['RTCPeerConnection', 'webkitRTCPeerConnection', 'mozRTCPeerConnection'].forEach((name) => {
    try { def(g, name, { value: undefined, writable: false, configurable: false }); } catch { /* noop */ }
  });

  const lockNull = (proto, prop) => {
    if (!proto) return;
    try { def(proto, prop, { get: () => null, set: () => {}, configurable: false }); } catch { /* noop */ }
  };
  const lockNoop = (proto, prop) => {
    if (!proto) return;
    try { def(proto, prop, { get: () => '', set: () => {}, configurable: false }); } catch { /* noop */ }
  };
  [g.HTMLIFrameElement && g.HTMLIFrameElement.prototype,
    g.HTMLFrameElement && g.HTMLFrameElement.prototype,
    g.HTMLObjectElement && g.HTMLObjectElement.prototype,
    g.HTMLEmbedElement && g.HTMLEmbedElement.prototype].forEach((proto) => {
    lockNull(proto, 'contentWindow');
    lockNull(proto, 'contentDocument');
  });
  [g.HTMLIFrameElement && g.HTMLIFrameElement.prototype,
    g.HTMLFrameElement && g.HTMLFrameElement.prototype].forEach((proto) => {
    lockNoop(proto, 'srcdoc');
    lockNoop(proto, 'src');
  });

  const isBlockedEl = (node) => {
    if (!node || typeof node !== 'object' || getNodeType(node) !== 1) return false;
    return call.call(reTest, blockedRe, getLocalName(node)) || call.call(reTest, blockedRe, getTagName(node));
  };

  const scrub = (node) => {
    if (!node || typeof node !== 'object') return node;
    const type = getNodeType(node);
    if (type === 1 && isBlockedEl(node)) {
      return call.call(createEl, getOwnerDoc(node), 'jenny-blocked-frame');
    }
    const query = type === 1 ? qsa : type === 9 ? docQsa : type === 11 ? fragQsa : null;
    if (query) {
      try {
        const list = call.call(query, node, blockedSel);
        for (let i = list.length - 1; i >= 0; i -= 1) {
          const item = list[i];
          const parent = getParent(item);
          if (parent) call.call(removeChild, parent, item);
        }
        const templates = call.call(query, node, 'template');
        for (let i = 0; i < templates.length; i += 1) {
          if (tmplContent) scrub(call.call(tmplContent, templates[i]));
        }
      } catch { /* noop */ }
    }
    if (type === 1 && tmplContent && call.call(ops.toLowerCase, getLocalName(node)) === 'template') {
      try { scrub(call.call(tmplContent, node)); } catch { /* noop */ }
    }
    if (type === 1 && shadowRootGet) {
      try {
        const sr = call.call(shadowRootGet, node);
        if (sr) scrub(sr);
      } catch { /* noop */ }
    }
    return node;
  };

  const wrapCreate = (proto, name, tagArg) => {
    const orig = proto && proto[name];
    if (typeof orig !== 'function') return;
    try {
      def(proto, name, {
        value(...args) {
          if (tagArg < args.length) {
            const coerced = strOf(args[tagArg]);
            args[tagArg] = call.call(reTest, blockedRe, coerced) ? 'jenny-blocked-frame' : coerced;
          }
          return apply.call(orig, this, args);
        },
        writable: false,
        configurable: false,
      });
    } catch { /* noop */ }
  };
  if (Doc) {
    wrapCreate(Doc.prototype, 'createElement', 0);
    wrapCreate(Doc.prototype, 'createElementNS', 1);
  }

  const wrapSetAttr = (proto, name, attrArg) => {
    const orig = proto && proto[name];
    if (typeof orig !== 'function') return;
    try {
      def(proto, name, {
        value(...args) {
          if (attrArg < args.length && isBlockedEl(this) && call.call(reTest, blockedAttrRe, strOf(args[attrArg]))) return;
          return apply.call(orig, this, args);
        },
        writable: false,
        configurable: false,
      });
    } catch { /* noop */ }
  };
  if (El) {
    wrapSetAttr(El.prototype, 'setAttribute', 0);
    wrapSetAttr(El.prototype, 'setAttributeNS', 1);
  }

  const wrapNodes = (proto, name, indices) => {
    const orig = proto && proto[name];
    if (typeof orig !== 'function') return;
    try {
      def(proto, name, {
        value(...args) {
          if (indices === null) {
            for (let i = 0; i < args.length; i += 1) args[i] = scrub(args[i]);
          } else {
            for (let i = 0; i < indices.length; i += 1) {
              const idx = indices[i];
              if (idx < args.length) args[idx] = scrub(args[idx]);
            }
          }
          return apply.call(orig, this, args);
        },
        writable: false,
        configurable: false,
      });
    } catch { /* noop */ }
  };
  if (Nd) {
    wrapNodes(Nd.prototype, 'appendChild', [0]);
    wrapNodes(Nd.prototype, 'insertBefore', [0]);
    wrapNodes(Nd.prototype, 'replaceChild', [0]);
  }
  if (El) wrapNodes(El.prototype, 'insertAdjacentElement', [1]);
  [El && El.prototype, Doc && Doc.prototype, Frag && Frag.prototype].forEach((proto) => {
    wrapNodes(proto, 'append', null);
    wrapNodes(proto, 'prepend', null);
    wrapNodes(proto, 'replaceChildren', null);
  });
  [El && El.prototype, CharData && CharData.prototype].forEach((proto) => {
    wrapNodes(proto, 'before', null);
    wrapNodes(proto, 'after', null);
    wrapNodes(proto, 'replaceWith', null);
  });
  if (Rng) {
    wrapNodes(Rng.prototype, 'insertNode', [0]);
    wrapNodes(Rng.prototype, 'surroundContents', [0]);
  }

  const wrapHtmlSetter = (proto, prop, scrubParent) => {
    const d = proto && descOf(proto, prop);
    if (!d || typeof d.set !== 'function') return;
    try {
      def(proto, prop, {
        get: d.get,
        set(val) {
          const parent = scrubParent ? getParent(this) : null;
          call.call(d.set, this, safeNeutralize(val));
          scrub(parent || this);
        },
        configurable: false,
      });
    } catch { /* noop */ }
  };
  if (El) {
    wrapHtmlSetter(El.prototype, 'innerHTML', false);
    wrapHtmlSetter(El.prototype, 'outerHTML', true);
  }
  if (SR) wrapHtmlSetter(SR.prototype, 'innerHTML', false);

  // scrubMode: 'result' | 'self' | 'parent'
  const wrapHtmlMethod = (proto, name, argIdx, scrubMode) => {
    const orig = proto && proto[name];
    if (typeof orig !== 'function') return;
    try {
      def(proto, name, {
        value(...args) {
          if (argIdx === null) {
            for (let i = 0; i < args.length; i += 1) args[i] = safeNeutralize(args[i]);
          } else if (argIdx < args.length) {
            args[argIdx] = safeNeutralize(args[argIdx]);
          }
          const result = apply.call(orig, this, args);
          if (scrubMode === 'result') return scrub(result);
          if (scrubMode === 'parent') scrub(getParent(this) || this);
          else if (scrubMode === 'self') scrub(this);
          return result;
        },
        writable: false,
        configurable: false,
      });
    } catch { /* noop */ }
  };
  if (El) {
    wrapHtmlMethod(El.prototype, 'insertAdjacentHTML', 1, 'parent');
    wrapHtmlMethod(El.prototype, 'setHTMLUnsafe', 0, 'self');
  }
  if (SR) wrapHtmlMethod(SR.prototype, 'setHTMLUnsafe', 0, 'self');
  if (Doc) {
    wrapHtmlMethod(Doc.prototype, 'write', null, 'self');
    wrapHtmlMethod(Doc.prototype, 'writeln', null, 'self');
    wrapHtmlMethod(Doc, 'parseHTMLUnsafe', 0, 'result');
  }
  if (DP) wrapHtmlMethod(DP.prototype, 'parseFromString', 0, 'result');
  if (Rng) wrapHtmlMethod(Rng.prototype, 'createContextualFragment', 0, 'result');

  if (typeof MO === 'function' && g.document) {
    try {
      const obs = new MO((records) => {
        for (let r = 0; r < records.length; r += 1) {
          const added = records[r].addedNodes;
          for (let j = 0; j < added.length; j += 1) {
            const item = added[j];
            if (isBlockedEl(item)) {
              const parent = getParent(item);
              if (parent) call.call(removeChild, parent, item);
            } else {
              scrub(item);
            }
          }
        }
      });
      obs.observe(g.document, { childList: true, subtree: true });
    } catch { /* noop */ }
  }
}

const PHONE_PAGE_FRAME_GUARD_SCRIPT = `<script>(${phoneFrameGuardInit.toString()})(${neutralizeFrameTags.toString()});</script>`;

module.exports = {
  PHONE_PAGE_FRAME_GUARD_SCRIPT,
  hasBlockedFrameTag,
  neutralizeFrameTags,
};
