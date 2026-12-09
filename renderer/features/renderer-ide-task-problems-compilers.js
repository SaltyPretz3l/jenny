/* renderer/features/renderer-ide-task-problems-compilers.js - compiler problem matchers for
 * the Workspace IDE's Run output (row 224 slice B4, plan
 * the workspace IDE toolchains plan section 6).
 *
 * Read from a line stream with ANSI already stripped:
 *   - gcc and clang: `path:line[:col]: (fatal error|error|warning): text [-Wname]`; the
 *     `note:` lines after a diagnostic (and its source snippet) are appended to its message,
 *     at most three; linker `path:line: undefined reference to ...` lines count too;
 *   - MSVC: `[n>]path(line[,col]): (fatal error|error|warning) C1234: text [project]`;
 *   - rustc and cargo, human format: an `error[E0308]: text` or `warning: text` header, then
 *     the `--> path:line:col` arrow within three lines;
 *   - CMake: `CMake Error at path:line (command):` and the first indented line under it.
 *
 * Each matcher is anchored and works on one line of at most 4096 characters, so a hostile
 * line costs one linear pass. The path is resolved by the host parser's `resolve`
 * (file-link-detect's containment rule): a path outside the workspace root or in a vendored
 * folder gives nothing. Carried state is bounded: one held gcc diagnostic with at most three
 * notes, one rust header, one CMake header. Output text is untrusted: it only becomes
 * marker text, never markup. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeTaskProblemsCompilers = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const MAX_LINE_CHARS = 4096;
  const MAX_NOTES = 3;
  const RUST_ARROW_WINDOW = 3; // the arrow is at most the third line after its rust header
  const CMAKE_MESSAGE_WINDOW = 4; // lines after a CMake header that may still carry its message
  const LINE_MAX = 100000000;

  const GCC_DIAGNOSTIC = /^(\S.*?):(\d+):(?:(\d+):)? (fatal error|error|warning): (.*)$/;
  const GCC_NOTE = /^(?:\S.*?:\d+:(?:\d+:)? )?note: (.*)$/;
  const GCC_LINKER = /^(\S.*?):(\d+): ((?:undefined reference to|multiple definition of) .*)$/;
  const GCC_FLAG = /^\[(-W[\w+=,-]{1,64})\]$/;
  const SNIPPET_LINE = /^(?:\s|\d+ \|)/;
  const MSVC_DIAGNOSTIC = /^[ \t]{0,8}(?:\d{1,4}>)?(\S.*?)\((\d+)(?:,(\d+))?\)\s*:\s*(fatal error|error|warning)\s+([A-Z]{1,5}\d{1,5})\s*:\s*(.*)$/;
  const MSVC_PROJECT = /\.(?:[A-Za-z]*proj|sln|targets|props)\]$/i;
  const RUST_HEADER = /^(error|warning)(?:\[([A-Za-z0-9_]{1,16})\])?: (\S.*)$/;
  const RUST_ARROW = /^ {0,16}--> (\S.*):(\d+):(\d+)$/;
  const CMAKE_HEADER = /^CMake (Error|Deprecation Warning|Warning(?: \(dev\))?) at (\S.*):(\d+)(?: \([^()]{0,128}\))?:$/;
  const FILE_EXTENSION = /\.[A-Za-z][A-Za-z0-9_+-]{0,15}$/;

  function toLine(value) {
    const n = Number(value);
    return Number.isInteger(n) && n >= 1 && n <= LINE_MAX ? n : 0;
  }

  // A path worth resolving names a folder or a file extension and is not a URL.
  function looksLikePath(path) {
    return path.indexOf('://') < 0 && (/[\\/]/.test(path) || FILE_EXTENSION.test(path));
  }

  // A trailing ` [-Wname]` (gcc, clang) moves out of the message into the code.
  function splitGccFlag(message) {
    const at = message.lastIndexOf(' [');
    if (at < 0 || message.charAt(message.length - 1) !== ']') return { message, code: '' };
    const flag = GCC_FLAG.exec(message.slice(at + 1));
    return flag ? { message: message.slice(0, at), code: flag[1] } : { message, code: '' };
  }

  // msbuild appends ` [C:\ws\app.vcxproj]` to every message: drop it.
  function dropProjectSuffix(message) {
    const at = message.lastIndexOf(' [');
    if (at < 0 || message.length - at > 1100 || !MSVC_PROJECT.test(message.slice(at))) return message;
    return message.slice(0, at);
  }

  /**
   * @param {object} deps
   * @param {(path: string, line: number, col: number) => ({path, line, col}|null)} deps.resolve
   *   the host parser's in-root resolution of a printed path; null outside the root or when vendored
   * @param {(link: object, severity: string, message: string, source: string, code?: string) => object} deps.problem
   */
  function createCompilerMatchers(deps) {
    const resolve = deps && typeof deps.resolve === 'function' ? deps.resolve : () => null;
    const problem = deps && typeof deps.problem === 'function' ? deps.problem : null;
    let held = null; // a gcc diagnostic still open for notes: { link, severity, message, code, notes }
    let rust = null; // { severity, message, code, age }
    let cmake = null; // { link, severity, age }

    function link(path, line, col) {
      const lineNo = toLine(line);
      if (!lineNo || !looksLikePath(path)) return null;
      return resolve(path, lineNo, toLine(col) || 0);
    }

    function release() {
      const open = held;
      held = null;
      return open ? problem(open.link, open.severity, open.message, 'gcc', open.code) : null;
    }

    // The note text of a `note:` line, or null when the line is not a note.
    function noteOf(text) {
      const note = GCC_NOTE.exec(text);
      return note ? note[1] : null;
    }

    function gcc(text) {
      const d = GCC_DIAGNOSTIC.exec(text);
      if (d) {
        const found = link(d[1], d[2], d[3]);
        if (!found) return null;
        const flag = splitGccFlag(d[5]);
        held = { link: found, severity: d[4] === 'warning' ? 'warning' : 'error', message: flag.message, code: flag.code, notes: 0 };
        return [];
      }
      const l = GCC_LINKER.exec(text);
      const found = l ? link(l[1], l[2], 0) : null;
      return found ? [problem(found, 'error', l[3], 'ld', '')] : null;
    }

    function msvc(text) {
      const m = MSVC_DIAGNOSTIC.exec(text);
      if (!m) return null;
      const found = link(m[1], m[2], m[3]);
      if (!found) return null;
      return [problem(found, m[4] === 'warning' ? 'warning' : 'error', dropProjectSuffix(m[6]), 'msvc', m[5])];
    }

    function rustLine(text) {
      const arrow = RUST_ARROW.exec(text);
      if (arrow) {
        const header = rust;
        rust = null;
        const found = header ? link(arrow[1], arrow[2], arrow[3]) : null;
        return found ? [problem(found, header.severity, header.message, 'rustc', header.code)] : null;
      }
      const h = RUST_HEADER.exec(text);
      if (h) rust = { severity: h[1], message: h[3], code: h[2] || '', age: 0 };
      else if (rust && (rust.age += 1) >= RUST_ARROW_WINDOW) rust = null;
      return null;
    }

    // The first indented line under a CMake header is its message; any other line drops it.
    function cmakeMessage(text) {
      const header = cmake;
      if (/^\s+\S/.test(text)) {
        cmake = null;
        return [problem(header.link, header.severity, text, 'cmake', '')];
      }
      if (!text.trim() && (header.age += 1) <= CMAKE_MESSAGE_WINDOW) return null;
      cmake = null;
      return undefined; // not consumed: the line is matched on its own
    }

    function cmakeHeader(text) {
      const h = CMAKE_HEADER.exec(text);
      if (!h) return false;
      const found = link(h[2], h[3], 0);
      cmake = found ? { link: found, severity: h[1] === 'Error' ? 'error' : 'warning', age: 0 } : null;
      return true;
    }

    /** problem[] when the line completes problems, null when it completes none. */
    function match(raw) {
      if (!problem) return null;
      const text = String(raw == null ? '' : raw).replace(/\r$/, '');
      if (text.length > MAX_LINE_CHARS) return null;
      const out = [];
      if (held) {
        const note = noteOf(text);
        if (note !== null) {
          if (held.notes < MAX_NOTES) {
            held.notes += 1;
            held.message += '\nnote: ' + note;
          }
          return null;
        }
        if (SNIPPET_LINE.test(text)) return null;
        out.push(release());
      }
      if (cmake) {
        const done = cmakeMessage(text);
        if (done !== undefined) return done;
      }
      const tail = text.trimEnd();
      let found = null;
      if (tail.indexOf(':') >= 0 || tail.indexOf('(') >= 0) found = gcc(tail) || msvc(tail);
      if (!found) found = rustLine(tail);
      if (found) out.push(...found);
      else cmakeHeader(tail);
      return out.length ? out : null;
    }

    /** Releases the held diagnostic and drops every carried header (a line of another tool, the run's end). */
    function flush() {
      const done = release();
      rust = null;
      cmake = null;
      return done ? [done] : null;
    }

    /** Drops every carried header and note without reporting anything (a new run, a root switch). */
    function reset() {
      held = null;
      rust = null;
      cmake = null;
    }

    return { match, flush, reset };
  }

  return { createCompilerMatchers };
});
