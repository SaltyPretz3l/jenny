/* renderer/features/renderer-ide-problems-lsp.js - the language-server additions to the Workspace IDE
 * Problems panel, kept out of the panel file: the dedupe of Run-output (`task`) markers against
 * language-server (`lsp`) markers, the wording of the running-servers list, the empty-state hint text and
 * the lazy subscription to the live bridge's status. All pure: the panel hands in the markers and the
 * bridge (`globalThis.rendererIdeLsp`) and keeps its own state. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeProblemsLsp = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  // A message compared across sources: trimmed, lower-cased, one trailing period dropped.
  function comparableMessage(message) {
    return String(message || '').trim().toLowerCase().replace(/\.$/, '');
  }

  // A Run-output (`task`) marker repeating a language server's (`lsp`) marker on the same file, line and
  // message is hidden; the server's stays.
  function dropRepeatedTaskMarkers(markers) {
    const keyOf = (marker) => JSON.stringify([marker.path, marker.line, comparableMessage(marker.message)]);
    const served = new Set();
    for (const marker of markers) {
      if (marker.owner === 'lsp') served.add(keyOf(marker));
    }
    return served.size ? markers.filter((marker) => marker.owner !== 'task' || !served.has(keyOf(marker))) : markers;
  }

  // Display names of the language servers that are running, for the empty-state hint.
  const SERVER_LANGUAGE_NAMES = {
    cpp: () => jt('ide.problems.language.cpp', 'C and C++'),
    python: () => jt('ide.problems.language.python', 'Python'),
    typescript: () => jt('ide.problems.language.typescript', 'TypeScript and JavaScript'),
    rust: () => jt('ide.problems.language.rust', 'Rust'),
  };

  // The ids of the languages whose server is ready; an absent or throwing bridge reads as none.
  function readyServerLanguages(bridge) {
    let ready;
    try {
      ready = bridge?.readyLanguages?.();
    } catch (_error) {
      ready = null;
    }
    return Array.isArray(ready) ? ready : [];
  }

  // "A", "A and B", "A, B and C" over the known language ids; '' when none.
  function languageListText(languages) {
    const names = languages.filter((language) => SERVER_LANGUAGE_NAMES[language]).map((language) => SERVER_LANGUAGE_NAMES[language]());
    if (names.length < 2) return names.join('');
    return jt('ide.problems.languageList', '{list} and {last}', { list: names.slice(0, -1).join(', '), last: names[names.length - 1] });
  }

  // With language servers running the hint names them; with none it is today's text.
  function emptyHintText(bridge) {
    const languages = languageListText(readyServerLanguages(bridge));
    return languages
      ? jt('ide.problems.emptyHintWithServers', 'Diagnostics from open files appear here: TypeScript, JavaScript, JSON and CSS, plus {languages} while their language servers run, and problems found in Run output.', { languages })
      : jt('ide.problems.emptyHintWithRun', 'Diagnostics from open TypeScript, JavaScript, JSON and CSS files, and problems found in Run output, appear here.');
  }

  // A lazy subscription to the bridge's status: bind() subscribes once a bridge with `onStatus` exists and
  // is a no-op afterwards; dispose() unsubscribes, and a later bind() subscribes again.
  function createStatusBinding(getBridge, onChange) {
    let off = null;
    return {
      bind() {
        if (off) return;
        const unsubscribe = getBridge()?.onStatus?.(onChange);
        if (typeof unsubscribe === 'function') off = unsubscribe;
      },
      dispose() {
        off?.();
        off = null;
      },
    };
  }

  return { dropRepeatedTaskMarkers, readyServerLanguages, languageListText, emptyHintText, createStatusBinding };
});
