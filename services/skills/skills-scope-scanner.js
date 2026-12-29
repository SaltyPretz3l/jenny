const fs = require('fs');
const path = require('path');
const { normalizeString } = require('../shared/normalize');
const { t } = require('../i18n-main');
const { SkillParseError, parseFrontmatter, splitFrontmatter } = require('./skills-frontmatter');

const SKILL_FILENAME = 'SKILL.md';
const SCOPE_BUNDLED = 'bundled';
const SCOPE_USER = 'user';
const SCOPE_PROJECT = 'project';
const MAX_DISCOVERED_SKILLS_PER_SCOPE = 128;
const MAX_SKILL_SCAN_DEPTH = 8;
const MAX_SKILL_SCAN_ENTRIES = 2048;
const MAX_SKILL_SCAN_MS = 500;
const MAX_SKILL_METADATA_BYTES = 15 * 1024;
const SKILL_COMMAND_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

function buildEntryFromFile(
  scope,
  rootPath,
  skillPath,
  realpathFn,
  readFileImpl = fs.readFileSync,
  displayPath = skillPath,
) {
  let content;
  if (readFileImpl === fs.readFileSync) {
    const fd = fs.openSync(skillPath, 'r');
    try {
      const buffer = Buffer.alloc(MAX_SKILL_METADATA_BYTES + 1);
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
      content = buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } else {
    content = String(readFileImpl(skillPath, 'utf8') || '');
  }
  if (Buffer.byteLength(content, 'utf8') > MAX_SKILL_METADATA_BYTES) {
    throw new SkillParseError('Skill exceeds the 15 KiB size limit.');
  }
  const { frontmatter } = splitFrontmatter(content);
  const metadata = parseFrontmatter(frontmatter);
  const realPath = realpathFn(skillPath);
  const relPath = path.relative(rootPath, skillPath) || SKILL_FILENAME;
  const explicitCommand = normalizeString(metadata.command).toLowerCase();
  const fallbackCommand = path.basename(path.dirname(skillPath)).trim().toLowerCase().replace(/_/g, '-');
  const commandInvalid = metadata.commandExplicit && !SKILL_COMMAND_PATTERN.test(explicitCommand);
  const command = SKILL_COMMAND_PATTERN.test(explicitCommand)
    ? explicitCommand
    : SKILL_COMMAND_PATTERN.test(fallbackCommand)
      ? fallbackCommand
      : '';
  return {
    scope,
    name: metadata.name || path.basename(path.dirname(skillPath)) || 'Unnamed Skill',
    description: metadata.description,
    command,
    commandInvalid,
    whenToUse: metadata.whenToUse,
    allowedTools: metadata.allowedTools,
    always: metadata.always === true,
    autoIndex: metadata.autoIndex !== false,
    // Discovery is metadata-only. The trusted sidecar owns body loading after
    // the source has been explicitly enabled.
    body: '',
    path: displayPath,
    realPath,
    relPath,
  };
}

function listSkillFiles(rootPath, options = {}) {
  const files = [];
  const fsImpl = options.fsImpl || fs;
  const includeStats = options.includeStats === true;
  const normalizeBound = (value, fallback, minimum, maximum) => {
    if (value === null || value === undefined || String(value).trim() === '') return fallback;
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return fallback;
    return Math.min(maximum, Math.max(minimum, Math.trunc(numeric)));
  };
  const maxFiles = normalizeBound(
    options.maxFiles,
    MAX_DISCOVERED_SKILLS_PER_SCOPE,
    1,
    MAX_DISCOVERED_SKILLS_PER_SCOPE
  );
  const maxDepth = normalizeBound(options.maxDepth, MAX_SKILL_SCAN_DEPTH, 0, MAX_SKILL_SCAN_DEPTH);
  const stack = [{ currentPath: rootPath, depth: 0 }];
  const deadline = performance.now() + MAX_SKILL_SCAN_MS;
  let visited = 0;
  Object.defineProperty(files, 'partial', { value: false, writable: true });
  while (stack.length) {
    const { currentPath, depth } = stack.shift();
    const entries = [];
    let directory;
    try {
      // Electron 43 has no ASAR opendir; bundled archive contents are immutable.
      const archiveEntries = options.bundled && /\.asar[\\/]/i.test(currentPath)
        ? fsImpl.readdirSync(currentPath, { withFileTypes: true }) : null;
      directory = archiveEntries ? null : fsImpl.opendirSync(currentPath);
      while (visited < MAX_SKILL_SCAN_ENTRIES && performance.now() < deadline) {
        const entry = archiveEntries ? archiveEntries.shift() : directory.readSync();
        if (!entry) break;
        visited += 1;
        entries.push(entry);
      }
    } catch (_error) {
      files.partial = true;
    } finally {
      directory?.closeSync();
    }
    const sortedEntries = entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of sortedEntries) {
      if (entry.isFile() && entry.name === SKILL_FILENAME) {
        const skillPath = path.join(currentPath, entry.name);
        let signatureEntry;
        if (includeStats) {
          try {
            const stats = fsImpl.statSync(skillPath);
            signatureEntry = [skillPath, Number(stats.mtimeMs || 0), Number(stats.size || 0)];
          } catch (error) {
            signatureEntry = [skillPath, 'error', String(error.code || error.message || 'unknown')];
          }
        }
        files.push(includeStats ? { skillPath, signatureEntry } : skillPath);
        if (files.length >= maxFiles) {
          files.partial = true;
          return files;
        }
      }
    }
    if (depth < maxDepth) {
      const directories = sortedEntries.filter((entry) => entry.isDirectory());
      for (const entry of directories) {
        stack.push({ currentPath: path.join(currentPath, entry.name), depth: depth + 1 });
      }
    }
    if (visited >= MAX_SKILL_SCAN_ENTRIES || performance.now() >= deadline) {
      files.partial = true;
      break;
    }
  }
  return files.sort((left, right) => {
    const leftPath = includeStats ? left.skillPath : left;
    const rightPath = includeStats ? right.skillPath : right;
    return leftPath.localeCompare(rightPath);
  });
}

// A project's `.jenny/skills` comes with the repository: it is read only as two real folders inside the
// project (JB-455), since a link or junction at either would point the scan anywhere.
function isRealProjectSkillsRoot(rootPath, fsImpl) {
  try {
    const stateDir = path.dirname(rootPath);
    if (!fsImpl.lstatSync(stateDir).isDirectory() || !fsImpl.lstatSync(rootPath).isDirectory()) return false;
    const inside = path.relative(fsImpl.realpathSync(path.dirname(stateDir)), fsImpl.realpathSync(rootPath));
    return inside !== '' && !inside.startsWith(`..${path.sep}`) && !path.isAbsolute(inside);
  } catch (_error) {
    return false;
  }
}

// One scope's root stat plus its (bounded) skill file walk, with stat signatures.
function scanScope(scopeDef, fsImpl) {
  const normalizedPath = normalizeString(scopeDef.root);
  let rootExists = false;
  let rootStats = null;
  let files = [];
  let unsafe = false;
  if (scopeDef.enabled && !scopeDef.blocked && normalizedPath) {
    try {
      rootExists = fsImpl.existsSync(normalizedPath);
    } catch (_error) {
      rootExists = false;
    }
    try {
      rootStats = fsImpl.statSync(normalizedPath);
    } catch (_error) {
      rootStats = null;
    }
    // Without stats the folder is neither walked nor watched.
    if (scopeDef.scope === SCOPE_PROJECT && rootStats?.isDirectory()
      && !isRealProjectSkillsRoot(normalizedPath, fsImpl)) {
      unsafe = true;
      rootStats = null;
    }
    if (rootStats?.isDirectory()) {
      files = listSkillFiles(normalizedPath, {
        fsImpl,
        includeStats: true,
        bundled: scopeDef.scope === SCOPE_BUNDLED,
      });
    }
  }
  return { scopeDef, normalizedPath, rootExists, rootStats, files, unsafe };
}

function buildWarning(scopeDef, skillPath, error) {
  const errorCode = normalizeString(error?.code).toLowerCase();
  const errorName = normalizeString(error?.name);
  let code = 'skill_load_failed';
  if (errorName === 'SkillParseError') {
    code = 'skill_parse_failed';
  } else if (errorCode === 'enoent' || errorCode === 'eacces' || errorCode === 'eperm') {
    code = 'skill_read_failed';
  } else if (errorCode === 'eloop') {
    code = 'skill_realpath_failed';
  }
  return {
    scope: scopeDef.scope,
    path: skillPath,
    code,
    message: normalizeString(error?.message) || 'Skill could not be loaded.',
  };
}

// A root that is there but must not be, or cannot be, read.
function unresolvedScope(scopeDef, normalizedPath, error) {
  return {
    scope: scopeDef.scope,
    label: scopeDef.label,
    path: normalizedPath,
    enabled: scopeDef.enabled,
    status: 'invalid',
    message: t('main.skills.folderResolveFailed', 'Skill folder could not be resolved safely.'),
    entries: [],
    warnings: [buildWarning(scopeDef, normalizedPath, error)],
  };
}

// Turns one scope's walk into the state shape the UI reads: every candidate is
// contained under the scope's real root and parsed (metadata only) or reported
// as a warning. `seenRealPaths` dedupes across scopes.
function readScope(scopeScan, seenRealPaths, { realpathImpl, readFileImpl, buildEntryFromFileImpl, log }) {
  const {
    scopeDef,
    normalizedPath,
    rootExists,
    rootStats,
    files,
  } = scopeScan;
  if (!scopeDef.enabled) {
    return {
      scope: scopeDef.scope,
      label: scopeDef.label,
      path: normalizedPath,
      enabled: false,
      status: 'disabled',
      message: t('main.skills.disabledInSettings', '{scope} skills are disabled in Settings.', { scope: scopeDef.label }),
      entries: [],
      warnings: [],
    };
  }
  if (scopeDef.blocked) {
    return {
      scope: scopeDef.scope,
      label: scopeDef.label,
      path: '',
      enabled: scopeDef.enabled,
      status: 'blocked',
      message: t('main.skills.workspaceRootRequired', 'Set a tools workspace root to enable project skills.'),
      entries: [],
    };
  }
  if (!normalizedPath) {
    return {
      scope: scopeDef.scope,
      label: scopeDef.label,
      path: '',
      enabled: scopeDef.enabled,
      status: 'missing',
      message: t('main.skills.folderNotConfigured', 'No skill folder is configured for this scope.'),
      entries: [],
    };
  }
  if (!rootExists) {
    return {
      scope: scopeDef.scope,
      label: scopeDef.label,
      path: normalizedPath,
      enabled: scopeDef.enabled,
      status: 'missing',
      message: t('main.skills.folderMissing', 'Skill folder does not exist yet.'),
      entries: [],
    };
  }
  if (scopeScan.unsafe) {
    const error = Object.assign(new Error('Project skills folder is a link or outside the project.'), { code: 'ELOOP' });
    const state = unresolvedScope(scopeDef, normalizedPath, error);
    const [warning] = state.warnings;
    log('WARN', `skills.${warning.code}`, { scope: scopeDef.scope, path: normalizedPath, message: warning.message });
    return state;
  }
  if (!rootStats || !rootStats.isDirectory()) {
    return {
      scope: scopeDef.scope,
      label: scopeDef.label,
      path: normalizedPath,
      enabled: scopeDef.enabled,
      status: 'invalid',
      message: t('main.skills.pathNotDirectory', 'Configured skill path is not a directory.'),
      entries: [],
    };
  }

  let realRoot;
  try {
    realRoot = realpathImpl(normalizedPath);
  } catch (error) {
    return unresolvedScope(scopeDef, normalizedPath, error);
  }
  const entries = [];
  const warnings = files.partial ? [{ scope: scopeDef.scope, path: normalizedPath,
    code: 'skill_load_failed', message: 'Skill discovery is partial: scan limit reached or directory unreadable.' }] : [];
  for (const { skillPath } of files) {
    let entry;
    try {
      const candidateRealPath = realpathImpl(skillPath);
      const relativeRealPath = path.relative(realRoot, candidateRealPath);
      if (!relativeRealPath || relativeRealPath.startsWith('..' + path.sep) || path.isAbsolute(relativeRealPath)) {
        const containmentError = new Error('Skill path resolves outside its configured source.');
        containmentError.code = 'EPERM';
        throw containmentError;
      }
      entry = buildEntryFromFileImpl(
        scopeDef.scope,
        realRoot,
        candidateRealPath,
        realpathImpl,
        readFileImpl,
        skillPath,
      );
    } catch (error) {
      const warning = buildWarning(scopeDef, skillPath, error);
      warnings.push(warning);
      log('WARN', `skills.${warning.code}`, {
        scope: scopeDef.scope,
        path: skillPath,
        message: warning.message,
      });
      continue;
    }
    if (seenRealPaths.has(entry.realPath)) {
      continue;
    }
    seenRealPaths.add(entry.realPath);
    if (entry.commandInvalid) {
      const warning = {
        scope: scopeDef.scope,
        path: skillPath,
        code: 'invalid_command',
        message: `Invalid skill command; using '${entry.command}' from the directory name.`,
      };
      warnings.push(warning);
      log('WARN', 'skills.invalid_command', {
        scope: scopeDef.scope,
        path: skillPath,
        message: warning.message,
      });
    }
    entries.push(entry);
  }
  return {
    scope: scopeDef.scope,
    label: scopeDef.label,
    path: normalizedPath,
    enabled: scopeDef.enabled,
    status: entries.length ? 'ready' : 'empty',
    message: entries.length
      ? entries.length === 1
        ? t('main.skills.availableOne', '{count} skill available.', { count: entries.length })
        : t('main.skills.availableOther', '{count} skills available.', { count: entries.length })
      : warnings.length
        ? t('main.skills.noneLoadable', 'No loadable skills found in this folder.')
        : t('main.skills.noneFound', 'No skills found in this folder yet.'),
    entries,
    warnings,
  };
}

module.exports = {
  MAX_SKILL_METADATA_BYTES,
  SCOPE_BUNDLED,
  SCOPE_PROJECT,
  SCOPE_USER,
  SKILL_COMMAND_PATTERN,
  buildEntryFromFile,
  listSkillFiles,
  readScope,
  scanScope,
};
