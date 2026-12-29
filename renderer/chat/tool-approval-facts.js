/* The approval card's app-derived facts, purpose bound and command preview, from
 * a tool call's input; never inferred from command text. tool-call-utils.js re-exports it. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.toolApprovalFacts = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  // A bidi override must not reorder a command someone approves from a preview.
  function showInvisible(text) {
    return String(text).replace(/(?![\t\n]|\r\n)[\p{Cc}\p{Cf}]/gu, (c) => `\u27E8U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}\u27E9`);
  }

  // Names for the effects a payload can declare -- not an ordering.
  // getApprovalFacts returns each tool's facts most consequential first.
  const APPROVAL_FACT_KINDS = Object.freeze({
    READ: 'read',
    WRITE: 'write',
    DELETE: 'delete',
    NETWORK: 'network',
    EXECUTE: 'execute',
  });

  const APPROVAL_PREVIEW_VALUE_MAX_CHARS = 240;
  // The fact kind of a single-path file tool (its label is localized below).
  const PATH_FACT_TARGETS = {
    Read: APPROVAL_FACT_KINDS.READ, Write: APPROVAL_FACT_KINDS.WRITE,
    Edit: APPROVAL_FACT_KINDS.WRITE, delete_file: APPROVAL_FACT_KINDS.DELETE,
  };
  const APPROVAL_PURPOSE_MAX_CHARS = 240;

  function createToolApprovalFacts(deps) {
    const { normalizeToolKind, normalizeString } = deps || {};
    if (typeof normalizeToolKind !== 'function' || typeof normalizeString !== 'function') {
      throw new TypeError('normalizeToolKind and normalizeString must be functions');
    }

    function getApprovalPurpose(input) {
      const args = input && typeof input === 'object' && !Array.isArray(input) ? input : null;
      if (!args || typeof args.purpose !== 'string') return '';
      const characters = Array.from(args.purpose.replace(/\s+/gu, ' ').trim());
      return characters.length > APPROVAL_PURPOSE_MAX_CHARS
        ? characters.slice(0, APPROVAL_PURPOSE_MAX_CHARS - 3).join('') + '...' : characters.join('');
    }

    function getApprovalFacts(toolName, input) {
      const args = input && typeof input === 'object' && !Array.isArray(input) ? input : null;
      if (!args) return [];

      const kind = normalizeToolKind(toolName);
      const path = normalizeString(args.path || args.file_path);
      switch (kind) {
        case 'Bash':
        case 'python_execute':
        case 'run_temp_script': {
          const source = normalizeString(
            kind === 'Bash' ? args.command : kind === 'python_execute' ? args.code : args.script
          );
          if (!source) return [];
          // Command/code text conceals any effect: never scan it for facts. cwd is declared.
          const facts = [{ kind: APPROVAL_FACT_KINDS.EXECUTE, label: jt('approval.facts.cannotInspect', 'Jenny cannot check what this does') }];
          const cwd = kind === 'python_execute' ? '' : normalizeString(args.cwd);
          if (cwd) facts.push({ kind: APPROVAL_FACT_KINDS.EXECUTE, label: jt('approval.facts.runsIn', 'Runs in {directory}', { directory: cwd }) });
          return facts;
        }
        case 'Read':
        case 'Write':
        case 'Edit':
        case 'delete_file': {
          if (!path) return [];
          const factKind = PATH_FACT_TARGETS[kind];
          const subtree = kind === 'delete_file' && args.recursive === true;
          const label = kind === 'Read' ? jt('approval.facts.readsPath', 'Reads {path}', { path }) : kind === 'Write' ? jt('approval.facts.writesPath', 'Writes {path}', { path }) : kind === 'Edit' ? jt('approval.facts.changesPath', 'Changes {path}', { path }) : subtree ? jt('approval.facts.deletesTree', 'Deletes {path} and everything under it', { path }) : jt('approval.facts.deletesPath', 'Deletes {path}', { path });
          return [{ kind: factKind, label }];
        }
        case 'Move':
        case 'move_file': {
          const moves = Array.isArray(args.moves) ? args.moves : [args];
          const hasInvalidPair = !moves.length || moves.some((move) => !move || typeof move !== 'object'
            || !normalizeString(move.source) || !normalizeString(move.destination));
          if (hasInvalidPair) return [];
          // overwrite is the declared difference between a move and a replacement.
          const one = moves.length === 1 ? moves[0] : null;
          return [
            { kind: APPROVAL_FACT_KINDS.DELETE,
              label: one ? jt('approval.facts.removesPath', 'Removes {path}', { path: normalizeString(one.source) }) : jt('approval.facts.removesSourcePaths', 'Removes {count} source paths', { count: moves.length }) },
            { kind: APPROVAL_FACT_KINDS.WRITE,
              label: one ? (args.overwrite === true ? jt('approval.facts.replacesPath', 'Replaces {path}', { path: normalizeString(one.destination) }) : jt('approval.facts.writesPath', 'Writes {path}', { path: normalizeString(one.destination) })) : (args.overwrite === true ? jt('approval.facts.replacesDestinationPaths', 'Replaces {count} destination paths', { count: moves.length }) : jt('approval.facts.writesDestinationPaths', 'Writes {count} destination paths', { count: moves.length })) },
          ];
        }
        case 'fetch_url': {
          const url = normalizeString(args.url);
          if (!url) return [];
          try {
            const host = new URL(url).host;
            return host ? [{ kind: APPROVAL_FACT_KINDS.NETWORK, label: jt('approval.facts.connectsTo', 'Connects to {host}', { host }) }] : [];
          } catch (_error) {
            return [];
          }
        }
        case 'web_search':
          return normalizeString(args.query)
            ? [{ kind: APPROVAL_FACT_KINDS.NETWORK, label: jt('approval.facts.searchesWeb', 'Searches the web') }] : [];
        case 'wiki_search':
          return normalizeString(args.query)
            ? [{ kind: APPROVAL_FACT_KINDS.READ, label: jt('approval.facts.searchesWikipedia', 'Searches offline Wikipedia') }] : [];
        case 'wiki_read': {
          const article = normalizeString(args.article);
          return [{
            kind: APPROVAL_FACT_KINDS.READ,
            label: article
              ? jt('approval.facts.readsWikipediaArticle', 'Reads offline Wikipedia article {article}', { article })
              : jt('approval.facts.readsWikipedia', 'Reads an offline Wikipedia article'),
          }];
        }
        case 'Glob':
        case 'glob_files':
        case 'Grep':
        case 'grep_search': {
          const noun = kind === 'Glob' || kind === 'glob_files' ? 'file names' : 'files';
          const label = path ? (noun === 'file names' ? jt('approval.facts.readsFileNamesUnder', 'Reads file names under {path}', { path }) : jt('approval.facts.readsFilesUnder', 'Reads files under {path}', { path })) : (noun === 'file names' ? jt('approval.facts.readsMatchingFileNames', 'Reads matching file names') : jt('approval.facts.readsMatchingFiles', 'Reads matching files'));
          return normalizeString(args.pattern) ? [{ kind: APPROVAL_FACT_KINDS.READ, label }] : [];
        }
        default:
          return [];
      }
    }

    function formatApprovalPreviewValue(value) {
      const text = value == null ? String(value) : String(value).replace(/\s+/gu, ' ').trim();
      return text.length <= APPROVAL_PREVIEW_VALUE_MAX_CHARS ? text
        : text.slice(0, APPROVAL_PREVIEW_VALUE_MAX_CHARS - 3) + '...';
    }

    /**
     * The payload being allowed: a command or code, a path tool's target,
     * else the input as pretty JSON. '' when there is nothing to preview.
     */
    function getApprovalCommandPreview(toolName, input) {
      const args = input && typeof input === 'object' && !Array.isArray(input) ? input : null;
      if (!args) return '';
      switch (normalizeToolKind(toolName)) {
        case 'Bash':
          return showInvisible(normalizeString(args.command));
        case 'python_execute':
          return showInvisible(normalizeString(args.code));
        case 'Read':
        case 'Write':
        case 'Edit':
        case 'delete_file':
          return normalizeString(args.path || args.file_path);
        case 'fetch_url':
          return normalizeString(args.url);
        case 'web_search':
          return normalizeString(args.query);
        case 'wiki_search':
          return normalizeString(args.query);
        case 'wiki_read': {
          const article = normalizeString(args.article);
          const section = normalizeString(args.section);
          return article && section ? article + ' · ' + section : article;
        }
        case 'run_temp_script':
          return showInvisible(normalizeString(args.script));
        case 'Move':
        case 'move_file':
          return (Array.isArray(args.moves) ? args.moves : [args])
            .filter((move) => move && typeof move === 'object')
            .map((move) => normalizeString(move.source) + ' -> ' + normalizeString(move.destination))
            .filter((pair) => pair !== ' -> ').join('\n');
        // Both spellings: TOOL_KIND_ALIASES leaves the manifest names alone.
        case 'Glob':
        case 'glob_files':
        case 'Grep':
        case 'grep_search':
          return normalizeString(args.pattern);
        // A stop is named by the app's own target (renderer-approval-block.js), never its raw id.
        case 'session_stop':
          return '';
        default: {
          const entries = Object.entries(args).filter(([key]) => key !== 'purpose');
          if (!entries.length) return '';
          const isFlat = entries.every(([, value]) => value === null || typeof value !== 'object');
          if (isFlat) {
            return entries.map(([key, value]) => key + ': ' + formatApprovalPreviewValue(value)).join('\n');
          }
          try {
            return JSON.stringify(Object.fromEntries(entries), null, 2);
          } catch (_error) {
            return '';
          }
        }
      }
    }

    return Object.freeze({
      APPROVAL_FACT_KINDS,
      getApprovalPurpose,
      getApprovalFacts,
      getApprovalCommandPreview,
      formatApprovalPreviewValue,
    });
  }

  return {
    APPROVAL_FACT_KINDS,
    createToolApprovalFacts,
    showInvisible,
  };
});
