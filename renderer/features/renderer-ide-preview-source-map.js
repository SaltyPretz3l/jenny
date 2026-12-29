/* renderer/features/renderer-ide-preview-source-map.js — pure, deterministic
 * HTML & CSS source mapper for Row 284 ("Point at something in a preview and
 * ask for a change", plain HTML/CSS trial).
 *
 * Security & honesty contract:
 *   - Runs in the parent renderer on raw workspace HTML and linked CSS text
 *     BEFORE staging into the sandboxed iframe.
 *   - Stamps static HTML elements with opaque per-build `data-jenny-el` tokens
 *     in the staged copy only (never written to disk).
 *   - Keeps the token -> { file, startLine, endLine, tag, snippet } and
 *     ruleId -> { file, selector, startLine, endLine, ... } lookup tables
 *     strictly in the parent. Untrusted iframe postMessages can only return
 *     opaque IDs, never file paths or line numbers.
 *   - The page may copy a token, so the frame links only the element that the
 *     parser made with it, and a token on another kind of element is refused.
 *   - Elements without a matching parent-issued token (e.g. created at runtime
 *     by JS) resolve with `linked: false` plus the nearest static ancestor
 *     container (if any) so the UI stops honestly instead of guessing. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-ide-preview-css-index'));
    return;
  }
  root.rendererIdePreviewSourceMap = factory(root.rendererIdePreviewCssIndex);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (cssIndex) {
  'use strict';

  const { MAX_CSS_RULES, countLineBreaks, createLayers, indexCssRules } = cssIndex;

  const MAX_HTML_ELEMENTS = 4000;
  const MAX_MATCHED_RULES = 3;
  const MAX_SHEETS = 200;
  const MAX_SNIPPET_CHARS = 320;
  const MAX_SNIPPET_LINES = 6;

  const VOID_TAGS = new Set([
    'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
    'link', 'meta', 'param', 'source', 'track', 'wbr',
  ]);
  // The frame runs scripts, so `noscript` holds text there, as `iframe` always does (JB-701).
  const RAW_TEXT_TAGS = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript']);
  const FOREIGN_TAGS = new Set(['svg', 'math']);
  const SKIP_STAMP_TAGS = new Set([
    'html', 'head', 'meta', 'link', 'title', 'style', 'script', 'base', 'noscript', 'template', 'xmp',
  ]);

  let buildCounter = 0;

  function splitLines(text) {
    return String(text || '').replace(/\r\n?/g, '\n').split('\n');
  }

  function sliceSnippet(lines, startLine, endLine) {
    const startIdx = Math.max(0, startLine - 1);
    const clampedEnd = Math.min(lines.length, Math.max(startLine, Math.min(endLine, startLine + MAX_SNIPPET_LINES - 1)));
    const raw = lines.slice(startIdx, clampedEnd).join('\n').trim();
    if (raw.length <= MAX_SNIPPET_CHARS) return raw;
    return `${raw.slice(0, MAX_SNIPPET_CHARS - 1).trimEnd()}…`;
  }

  function isNameStart(ch) {
    return (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122);
  }

  // A tag's name runs to the first blank, `/` or `>`: `<my.card>` is one name.
  function endsName(ch) {
    return ch === 62 || ch === 47 || ch === 32 || (ch >= 9 && ch <= 13 && ch !== 11);
  }

  function findRawTagEnd(html, lowerHtml, from, tagName) {
    const needle = `</${tagName}`;
    let pos = from;
    while (pos < html.length) {
      const idx = lowerHtml.indexOf(needle, pos);
      if (idx < 0) return -1;
      const after = idx + needle.length;
      const ch = after < html.length ? html.charCodeAt(after) : 62;
      if (ch === 62 || ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 47) {
        return idx;
      }
      pos = after;
    }
    return -1;
  }

  /**
   * Scans raw HTML text, stamps static elements with `data-jenny-el="b<seq>-<random>-h<n>"`,
   * records exact 1-based line ranges in `htmlMap`, and extracts inline `<style>`
   * blocks with their exact 1-based starting line in `filePath`. `<style>` and
   * `<link>` get a token of their own, by which the frame knows a disabled sheet.
   */
  function annotateHtmlSource(rawHtml, filePath) {
    const html = String(rawHtml || '');
    const file = String(filePath || '');
    // Each token has a part of its own that a page's script cannot work out for an element still to come (JB-700).
    const build = `b${++buildCounter}`;
    const token = (kind, seq) => `${build}-${globalThis.crypto.getRandomValues(new Uint32Array(1))[0].toString(36)}-${kind}${seq}`;
    const lines = splitLines(html);
    const htmlMap = new Map();
    const inlineStyles = [];
    const stack = [];
    const chunks = [];
    let lowerHtml = null;
    let lastEmit = 0;
    let i = 0;
    let line = 1;
    let elemSeq = 0;
    let sheetSeq = 0;
    let templateDepth = 0;

    function advanceTo(nextIndex) {
      if (nextIndex > i) {
        line += countLineBreaks(html, i, nextIndex);
        i = nextIndex;
      }
    }

    while (i < html.length) {
      const lt = html.indexOf('<', i);
      if (lt < 0) {
        advanceTo(html.length);
        break;
      }
      advanceTo(lt);

      // HTML comment: <!-- ... -->
      if (html.startsWith('<!--', i)) {
        const end = html.indexOf('-->', i + 4);
        advanceTo(end < 0 ? html.length : end + 3);
        continue;
      }
      // Declaration / DOCTYPE / CDATA: <! ... >
      if (html.charCodeAt(i + 1) === 33) {
        const end = html.indexOf('>', i + 2);
        advanceTo(end < 0 ? html.length : end + 1);
        continue;
      }
      // Processing instruction: <? ... >
      if (html.charCodeAt(i + 1) === 63) {
        const end = html.indexOf('>', i + 2);
        advanceTo(end < 0 ? html.length : end + 1);
        continue;
      }
      // Closing tag: </tag>
      if (html.charCodeAt(i + 1) === 47) {
        let j = i + 2;
        while (j < html.length && !endsName(html.charCodeAt(j))) j += 1;
        const closeName = html.slice(i + 2, j).toLowerCase();
        const gt = html.indexOf('>', j);
        const closeEnd = gt < 0 ? html.length : gt + 1;
        advanceTo(closeEnd);
        if (closeName === 'template' && templateDepth > 0) templateDepth -= 1;
        if (closeName) {
          for (let s = stack.length - 1; s >= Math.max(0, stack.length - 12); s -= 1) {
            if (stack[s].tag === closeName) {
              const entry = stack[s];
              entry.endLine = Math.max(entry.startLine, line);
              entry.snippet = sliceSnippet(lines, entry.startLine, entry.endLine);
              stack.splice(s);
              break;
            }
          }
        }
        continue;
      }

      // Opening tag: <tag ...>
      if (!isNameStart(html.charCodeAt(i + 1))) {
        advanceTo(i + 1);
        continue;
      }
      const tagStartLine = line;
      let j = i + 1;
      while (j < html.length && !endsName(html.charCodeAt(j))) j += 1;
      const tagName = html.slice(i + 1, j).toLowerCase();

      // Scan attributes safely past quoted attribute values to locate tag close `>` / `/>`.
      let quote = 0;
      let cursor = j;
      let hasInlineStyle = false;
      let styleMedia = '';
      let attrStart = -1;
      let lastAttrName = '';
      let expectingValue = false;
      let valueStart = -1;
      function recordAttr(name, value) {
        if (name === 'style') hasInlineStyle = true;
        else if (tagName === 'style' && name === 'media') styleMedia = value.trim();
      }
      while (cursor < html.length) {
        const ch = html.charCodeAt(cursor);
        if (quote) {
          if (ch === quote) {
            recordAttr(lastAttrName, html.slice(valueStart, cursor));
            quote = 0;
            expectingValue = false;
            valueStart = -1;
          }
        } else if (ch === 62) { // '>'
          if (attrStart >= 0) recordAttr(html.slice(attrStart, cursor).toLowerCase(), '');
          else if (valueStart >= 0) recordAttr(lastAttrName, html.slice(valueStart, cursor));
          break;
        } else if (expectingValue) {
          if (ch === 34 || ch === 39) {
            quote = ch;
            valueStart = cursor + 1;
          } else if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
            if (valueStart >= 0) {
              recordAttr(lastAttrName, html.slice(valueStart, cursor));
              expectingValue = false;
              valueStart = -1;
            }
          } else if (valueStart < 0) {
            valueStart = cursor;
          }
        } else if (ch === 61) { // '='
          if (attrStart >= 0) {
            lastAttrName = html.slice(attrStart, cursor).toLowerCase();
            recordAttr(lastAttrName, '');
            attrStart = -1;
          }
          expectingValue = true;
          valueStart = -1;
        } else if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 47) {
          if (attrStart >= 0) {
            lastAttrName = html.slice(attrStart, cursor).toLowerCase();
            recordAttr(lastAttrName, '');
            attrStart = -1;
          }
        } else if (attrStart < 0) {
          attrStart = cursor;
          lastAttrName = '';
        }
        cursor += 1;
      }
      if (cursor >= html.length) {
        advanceTo(html.length);
        break;
      }

      // `<img src=a.png/>`: that slash belongs to the value, not to the tag (JB-701).
      const selfClosing = VOID_TAGS.has(tagName)
        || (cursor > j && html.charCodeAt(cursor - 1) === 47 && valueStart < 0);
      const tagEnd = cursor + 1;
      const openEndLine = tagStartLine + countLineBreaks(html, i, tagEnd);

      const shouldStamp = !SKIP_STAMP_TAGS.has(tagName)
        && elemSeq < MAX_HTML_ELEMENTS;

      let stampedEntry = null;
      let sheet = '';
      // A style inside `<template>` styles nothing until a script copies it out.
      function addInlineStyle(from, to, startLine) {
        if (tagName !== 'style' || templateDepth > 0) return;
        inlineStyles.push({ file, startLine, text: html.slice(from, to), media: styleMedia, sheet });
      }
      // Right after the name: no value there to grow, and of two attributes with one name the first counts.
      function stamp(id) {
        chunks.push(html.slice(lastEmit, j), ` data-jenny-el="${id}"`);
        lastEmit = j;
      }
      if ((tagName === 'style' || tagName === 'link') && sheetSeq < MAX_SHEETS) {
        sheet = token('s', ++sheetSeq);
        stamp(sheet);
      }
      if (shouldStamp) {
        const id = token('h', ++elemSeq);
        stamp(id);
        stampedEntry = {
          id,
          file,
          tag: tagName,
          startLine: tagStartLine,
          endLine: openEndLine,
          hasInlineStyle,
          snippet: sliceSnippet(lines, tagStartLine, openEndLine),
        };
        htmlMap.set(id, stampedEntry);
        if (!selfClosing && !RAW_TEXT_TAGS.has(tagName)) {
          stack.push(stampedEntry);
        }
      }

      advanceTo(tagEnd);
      if (tagName === 'template') templateDepth += 1;
      // Everything after `<plaintext>` is text.
      if (tagName === 'plaintext') {
        advanceTo(html.length);
        break;
      }

      // Raw-text elements (<script>, <style>, <textarea>, <title>): jump to closing tag. `<script/>` closes itself
      // only inside SVG or MathML.
      if (RAW_TEXT_TAGS.has(tagName) && !(selfClosing && stack.some((entry) => FOREIGN_TAGS.has(entry.tag)))) {
        const contentStart = i;
        const contentStartLine = line;
        if (lowerHtml === null) lowerHtml = html.toLowerCase();
        const rawClose = findRawTagEnd(html, lowerHtml, contentStart, tagName);
        if (rawClose < 0) {
          addInlineStyle(contentStart, html.length, contentStartLine);
          advanceTo(html.length);
          if (stampedEntry) {
            stampedEntry.endLine = Math.max(stampedEntry.startLine, line);
            stampedEntry.snippet = sliceSnippet(lines, stampedEntry.startLine, stampedEntry.endLine);
          }
          break;
        }
        addInlineStyle(contentStart, rawClose, contentStartLine);
        const rawCloseGt = html.indexOf('>', rawClose);
        advanceTo(rawCloseGt < 0 ? html.length : rawCloseGt + 1);
        if (stampedEntry) {
          stampedEntry.endLine = Math.max(stampedEntry.startLine, line);
          stampedEntry.snippet = sliceSnippet(lines, stampedEntry.startLine, stampedEntry.endLine);
        }
      }
    }

    chunks.push(html.slice(lastEmit));
    return {
      html: chunks.join(''),
      htmlMap,
      inlineStyles,
      elementCount: elemSeq,
    };
  }

  /**
   * Builds the parent-owned source map and iframe CSS rule descriptors from an
   * annotated HTML result + loaded local stylesheets.
   */
  function createSourceMap(opts) {
    const o = opts || {};
    const htmlMap = o.htmlMap instanceof Map ? o.htmlMap : new Map();
    const inlineStyles = Array.isArray(o.inlineStyles) ? o.inlineStyles : [];
    const cssSources = Array.isArray(o.cssSources) ? o.cssSources : [];
    const cssMap = new Map();
    const found = [];
    const layers = createLayers();
    let seq = 0;

    function addSheet(file, text, baseLine, initialMedia, sheet) {
      const remaining = MAX_CSS_RULES - found.length;
      if (remaining <= 0) return;
      const indexed = indexCssRules(text, file, {
        baseLine,
        initialMedia,
        idPrefix: 'r',
        startSeq: seq,
        maxRules: remaining,
        layers,
      });
      seq = indexed.nextSeq;
      for (const rule of indexed.rules) {
        cssMap.set(rule.id, rule);
        found.push({ rule, sheet });
      }
    }

    const usedInline = new Set();
    const hasOrderedInline = cssSources.some((entry) => entry && entry.kind === 'inline');
    if (hasOrderedInline) {
      // Preserve exact document cascade order across interleaved <link> and <style>.
      for (const entry of cssSources) {
        if (!entry) continue;
        if (entry.kind === 'inline') {
          const style = inlineStyles[entry.index];
          if (style) {
            usedInline.add(entry.index);
            addSheet(style.file, style.text, style.startLine, entry.media || style.media || '', style.sheet);
          }
        } else if (typeof entry.path === 'string' && typeof entry.text === 'string') {
          addSheet(entry.path, entry.text, 1, entry.media || '', entry.sheet);
        }
      }
    } else {
      for (let idx = 0; idx < inlineStyles.length; idx += 1) {
        const style = inlineStyles[idx];
        usedInline.add(idx);
        addSheet(style.file, style.text, style.startLine, style.media || '', style.sheet);
      }
      for (const sheet of cssSources) {
        if (sheet && typeof sheet.path === 'string' && typeof sheet.text === 'string') {
          addSheet(sheet.path, sheet.text, 1, sheet.media || '', sheet.sheet);
        }
      }
    }
    for (let idx = 0; idx < inlineStyles.length; idx += 1) {
      if (usedInline.has(idx)) continue;
      const style = inlineStyles[idx];
      addSheet(style.file, style.text, style.startLine, style.media || '', style.sheet);
    }

    // What the frame needs to find a rule's place in the cascade; the layers are ranked once all sheets are read.
    layers.rank();
    const iframeCssRules = found.filter(({ rule }) => rule.sel).map(({ rule, sheet }) => ({
      id: rule.id,
      sel: rule.sel,
      spec: rule.spec,
      ...(rule.alts.length > 1 ? { alts: rule.alts } : {}),
      ...(rule.when.length ? { when: rule.when } : {}),
      ...(rule.layer.parent ? { layer: rule.layer.rank } : {}),
      ...(rule.important ? { important: true } : {}),
      ...(sheet ? { sheet } : {}),
    }));

    function resolvePick(rawPick) {
      if (!rawPick || typeof rawPick !== 'object') return null;
      const element = typeof rawPick.element === 'string' ? rawPick.element : '';
      const text = typeof rawPick.text === 'string' ? rawPick.text : '';
      const srcId = typeof rawPick.srcId === 'string' ? rawPick.srcId : '';
      const stamped = srcId && htmlMap.has(srcId) ? htmlMap.get(srcId) : null;
      // A script may have put the token on another element (JB-700).
      const shown = element.toLowerCase();
      const htmlEntry = stamped && (shown === stamped.tag || ['.', '#'].some((mark) => shown.startsWith(stamped.tag + mark))) ? stamped : null;
      if (!htmlEntry) {
        const containerId = typeof rawPick.containerSrcId === 'string' ? rawPick.containerSrcId : '';
        const container = containerId && htmlMap.has(containerId) ? htmlMap.get(containerId) : null;
        return {
          linked: false,
          element,
          text,
          container,
        };
      }
      const matchedIds = Array.isArray(rawPick.cssRuleIds) ? rawPick.cssRuleIds : [];
      const seen = new Set();
      const matched = [];
      // matchCssRules puts cascade winners first.
      for (let idx = 0; idx < matchedIds.length && matched.length < MAX_MATCHED_RULES; idx += 1) {
        const rid = typeof matchedIds[idx] === 'string' ? matchedIds[idx] : '';
        if (!rid || seen.has(rid) || !cssMap.has(rid)) continue;
        seen.add(rid);
        matched.push(cssMap.get(rid));
      }
      return {
        linked: true,
        element,
        text,
        html: htmlEntry,
        cssRules: matched,
      };
    }

    return {
      htmlMap,
      cssMap,
      iframeCssRules,
      resolvePick,
    };
  }

  return {
    MAX_CSS_RULES,
    MAX_HTML_ELEMENTS,
    MAX_MATCHED_RULES,
    annotateHtmlSource,
    createSourceMap,
    indexCssRules,
  };
});
