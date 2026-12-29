'use strict';

/**
 * services/skills/skills-authoring.js
 *
 * Desktop-personal skill read-for-edit, atomic save, first-time scope
 * activation, and undoable soft-delete for Row 281. Keeps `skills-service.js`
 * slim and enforces strict realpath/symlink containment on every disk write.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizeString } = require('../shared/normalize');
const { t } = require('../i18n-main');
const { removeTreeSync } = require('../fs-remove-no-follow');
const { authorityProjectRoot, createScopeFolder } = require('../skills-project-scope');
const { parseFrontmatter, splitFrontmatter } = require('./skills-frontmatter');
const {
  MAX_SKILL_METADATA_BYTES,
  SCOPE_BUNDLED,
  SCOPE_PROJECT,
  SCOPE_USER,
  listSkillFiles,
} = require('./skills-scope-scanner');
const {
  SKILL_COMMAND_PATTERN,
  validateSkillDraft,
} = require('./skills-serializer');

const SKILL_FILENAME = 'SKILL.md';
const UNDO_TTL_MS = 5 * 60 * 1000;
const MAX_UNDO_ENTRIES = 10;
const MAX_SLUG_DEPTH = 8;
const SAFE_SLUG_SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function isInsideRoot(rootPath, candidatePath) {
  const rel = path.relative(rootPath, candidatePath);
  return Boolean(rel) && !rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel);
}

function assertNoSymlinkSegments(baseDir, targetPath, fsImpl = fs) {
  const rel = path.relative(baseDir, targetPath);
  if (!rel || rel.startsWith(`..${path.sep}`) || rel === '..' || path.isAbsolute(rel)) {
    throw Object.assign(new Error('Target path escapes its skill root.'), { code: 'unsafe_path' });
  }
  const parts = rel.split(path.sep).filter(Boolean);
  let cursor = baseDir;
  for (const part of parts) {
    cursor = path.join(cursor, part);
    const stat = fsImpl.lstatSync(cursor, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) {
      throw Object.assign(new Error('Skill folder or file is a link, so nothing was changed.'), { code: 'unsafe_path' });
    }
  }
}

function assertRealScopeRoot(scope, rootPath, fsImpl = fs) {
  if (!rootPath) {
    throw Object.assign(new Error('No skill folder is available for this scope.'), { code: 'scope_unavailable' });
  }
  if (scope === SCOPE_PROJECT) {
    const dotJenny = path.dirname(rootPath);
    for (const dir of [dotJenny, rootPath]) {
      const stat = fsImpl.lstatSync(dir, { throwIfNoEntry: false });
      if (stat?.isSymbolicLink()) {
        throw Object.assign(new Error('Project skills folder is a link, so nothing was changed.'), { code: 'unsafe_path' });
      }
    }
    const projectDir = path.dirname(dotJenny);
    const realProject = fsImpl.realpathSync(projectDir);
    if (fsImpl.existsSync(rootPath)) {
      const realRoot = fsImpl.realpathSync(rootPath);
      if (!isInsideRoot(realProject, realRoot)) {
        throw Object.assign(new Error('Project skills folder resolves outside the project.'), { code: 'unsafe_path' });
      }
      return realRoot;
    }
    return rootPath;
  }
  const stat = fsImpl.lstatSync(rootPath, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) {
    throw Object.assign(new Error('Personal skills folder is a link, so nothing was changed.'), { code: 'unsafe_path' });
  }
  return fsImpl.existsSync(rootPath) ? fsImpl.realpathSync(rootPath) : rootPath;
}

function resolveScopeRoot(skillService, scope, authority) {
  if (scope === SCOPE_USER) return skillService.getUserRoot();
  if (scope === SCOPE_PROJECT) {
    return authority !== undefined ? authorityProjectRoot(authority) : skillService.getProjectRoot();
  }
  return '';
}

function countSkillsInScopeDir(rootPath, fsImpl = fs) {
  if (!rootPath) return 0;
  try {
    const stat = fsImpl.lstatSync(rootPath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return 0;
    return listSkillFiles(rootPath, { fsImpl, includeStats: false }).length;
  } catch (_error) {
    return 0;
  }
}

function parseSkillId(id) {
  const clean = normalizeString(id);
  const slash = clean.indexOf('/');
  if (slash <= 0 || slash === clean.length - 1) return null;
  const scope = clean.slice(0, slash);
  const slug = clean.slice(slash + 1);
  if (!slug || slug.includes('\\') || slug.includes('\0') || slug.includes(':')) return null;
  const segments = slug.split('/');
  if (segments.length === 0 || segments.length > MAX_SLUG_DEPTH) return null;
  if (segments.some((seg) => !SAFE_SLUG_SEGMENT_RE.test(seg) || seg === '.' || seg === '..')) return null;
  return { scope, slug };
}

function assertNoNestedSymlinks(rootDir, fsImpl = fs) {
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    const stat = fsImpl.lstatSync(dir, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) {
      throw Object.assign(new Error('Skill folder contains a link, so nothing was changed.'), { code: 'unsafe_path' });
    }
    if (!stat?.isDirectory()) continue;
    const entries = fsImpl.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const entryStat = fsImpl.lstatSync(full, { throwIfNoEntry: false });
      if (entryStat?.isSymbolicLink()) {
        throw Object.assign(new Error('Skill folder contains a link, so nothing was changed.'), { code: 'unsafe_path' });
      }
      if (entryStat?.isDirectory()) stack.push(full);
    }
  }
}

function countExtraFilesInSkillDir(skillDir, fsImpl = fs) {
  let count = 0;
  const stack = [skillDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fsImpl.readdirSync(dir, { withFileTypes: true });
    } catch (_error) {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (!(dir === skillDir && entry.name === SKILL_FILENAME)) {
        count += 1;
      }
    }
  }
  return count;
}

function collectCollisionEntries(skillService, { authority, fsImpl }) {
  // Include entries from all scopes on disk (even if a scope is currently off)
  // so saving a skill does not collide once that scope is turned on.
  const state = skillService.getState(authority !== undefined ? { authority } : {});
  const entries = [...(state.entries || [])];
  const seenIds = new Set(entries.map((entry) => entry.id));
  for (const scope of [SCOPE_USER, SCOPE_PROJECT]) {
    const rootPath = resolveScopeRoot(skillService, scope, authority);
    if (!rootPath) continue;
    try {
      const stat = fsImpl.lstatSync(rootPath, { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;
      const realRoot = fsImpl.realpathSync(rootPath);
      for (const filePath of listSkillFiles(realRoot, { fsImpl })) {
        const rel = path.relative(realRoot, filePath).replace(/\\/g, '/');
        const slug = rel.endsWith(`/${SKILL_FILENAME}`) ? rel.slice(0, -(`/${SKILL_FILENAME}`).length) : '';
        const id = `${scope}/${slug}`;
        if (!slug || seenIds.has(id)) continue;
        try {
          const fStat = fsImpl.lstatSync(filePath, { throwIfNoEntry: false });
          if (!fStat || fStat.isSymbolicLink() || !fStat.isFile() || fStat.size > MAX_SKILL_METADATA_BYTES) continue;
          const content = fsImpl.readFileSync(filePath, 'utf8');
          const { frontmatter } = splitFrontmatter(content);
          const meta = parseFrontmatter(frontmatter);
          const cmd = normalizeString(meta.command).toLowerCase()
            || path.basename(path.dirname(filePath)).toLowerCase().replace(/_/g, '-');
          entries.push({ id, scope, name: meta.name || slug, command: cmd });
          seenIds.add(id);
        } catch (_err) { /* skip unreadable */ }
      }
    } catch (_error) { /* skip unreadable root */ }
  }
  return entries;
}

function createSkillAuthoringManager({
  skillService,
  userDataPath = '',
  isEnabled = () => true,
  fsImpl = fs,
  now = () => Date.now(),
} = {}) {
  const undoEntries = new Map();
  let disposed = false;

  function assertAllowed() {
    if (disposed) throw Object.assign(new Error('Skills authoring is unavailable.'), { code: 'unavailable' });
    if (!isEnabled()) throw Object.assign(new Error('Skill authoring is turned off.'), { code: 'feature_disabled' });
  }

  function undoBaseDir() {
    const base = normalizeString(userDataPath) || path.join(os.tmpdir(), 'jenny-deleted-skills');
    return path.join(base, 'tmp', 'deleted-skills');
  }

  function removeDirSafe(dirPath) {
    try {
      removeTreeSync(dirPath, { fsImpl });
    } catch (_error) { /* best effort */ }
  }

  function moveDir(srcPath, destPath) {
    try {
      fsImpl.renameSync(srcPath, destPath);
    } catch (error) {
      if (error?.code !== 'EXDEV') throw error;
      try {
        fsImpl.cpSync(srcPath, destPath, { recursive: true, errorOnExist: true, force: false });
      } catch (copyError) {
        removeDirSafe(destPath);
        throw copyError;
      }
      try {
        removeTreeSync(srcPath, { fsImpl });
      } catch (removeError) {
        removeDirSafe(destPath);
        throw removeError;
      }
    }
  }

  function pruneExpiredUndos() {
    const cutoff = now() - UNDO_TTL_MS;
    for (const [token, item] of undoEntries.entries()) {
      if (item.deletedAt < cutoff) {
        removeDirSafe(item.stagedDir);
        undoEntries.delete(token);
      }
    }
    while (undoEntries.size > MAX_UNDO_ENTRIES) {
      const oldestKey = undoEntries.keys().next().value;
      const oldest = undoEntries.get(oldestKey);
      if (oldest) removeDirSafe(oldest.stagedDir);
      undoEntries.delete(oldestKey);
    }
  }

  function readForEdit({ id, authority } = {}) {
    assertAllowed();
    const parsed = parseSkillId(id);
    if (!parsed) return { ok: false, code: 'invalid_id', message: t('main.skills.authoring.invalidId', 'Skill identifier is invalid.') };
    if (parsed.scope === SCOPE_BUNDLED) {
      return { ok: false, code: 'read_only', message: t('main.skills.authoring.bundledReadOnly', 'Bundled skills cannot be edited.') };
    }
    if (parsed.scope !== SCOPE_USER && parsed.scope !== SCOPE_PROJECT) {
      return { ok: false, code: 'invalid_scope', message: t('main.skills.authoring.unknownScope', 'Unknown skill scope.') };
    }
    const rootPath = resolveScopeRoot(skillService, parsed.scope, authority);
    let realRoot;
    try {
      realRoot = assertRealScopeRoot(parsed.scope, rootPath, fsImpl);
    } catch (error) {
      return { ok: false, code: error.code || 'unsafe_path', message: error.message };
    }
    const skillDir = path.join(realRoot, ...parsed.slug.split('/'));
    if (!isInsideRoot(realRoot, skillDir)) {
      return { ok: false, code: 'unsafe_path', message: t('main.skills.authoring.invalidId', 'Skill identifier is invalid.') };
    }
    const skillFile = path.join(skillDir, SKILL_FILENAME);
    try {
      assertNoSymlinkSegments(realRoot, skillFile, fsImpl);
    } catch (error) {
      return { ok: false, code: error.code || 'unsafe_path', message: error.message };
    }
    const fileStat = fsImpl.lstatSync(skillFile, { throwIfNoEntry: false });
    if (!fileStat || !fileStat.isFile()) {
      return { ok: false, code: 'not_found', message: t('main.skills.authoring.notFound', 'That skill file is no longer on disk.') };
    }
    if (fileStat.size > MAX_SKILL_METADATA_BYTES) {
      return { ok: false, code: 'too_large', message: t('main.skills.authoring.tooLarge', 'Skill file exceeds the 15 KB limit.') };
    }
    const raw = fsImpl.readFileSync(skillFile, 'utf8');
    if (Buffer.byteLength(raw, 'utf8') > MAX_SKILL_METADATA_BYTES) {
      return { ok: false, code: 'too_large', message: t('main.skills.authoring.tooLarge', 'Skill file exceeds the 15 KB limit.') };
    }
    const { frontmatter, body } = splitFrontmatter(raw);
    const meta = parseFrontmatter(frontmatter);
    const fallbackCommand = path.basename(skillDir).toLowerCase().replace(/_/g, '-');
    const command = SKILL_COMMAND_PATTERN.test(normalizeString(meta.command).toLowerCase())
      ? normalizeString(meta.command).toLowerCase()
      : (SKILL_COMMAND_PATTERN.test(fallbackCommand) ? fallbackCommand : '');
    const projectName = parsed.scope === SCOPE_PROJECT ? path.basename(path.dirname(path.dirname(realRoot))) : '';
    return {
      ok: true,
      skill: {
        id: `${parsed.scope}/${parsed.slug}`,
        scope: parsed.scope,
        slug: parsed.slug,
        projectName,
        path: skillFile,
        digest: sha256Hex(raw),
        extraFileCount: countExtraFilesInSkillDir(skillDir, fsImpl),
        draft: {
          name: meta.name || path.basename(skillDir),
          command,
          description: meta.description,
          autoIndex: meta.autoIndex !== false,
          whenToUse: meta.whenToUse,
          allowedTools: meta.allowedTools,
          instructions: body.trim(),
        },
      },
    };
  }

  function save({ scope, authority, editingId = '', expectedDigest = '', draft = {} } = {}) {
    assertAllowed();
    const targetScope = normalizeString(scope).toLowerCase();
    if (targetScope !== SCOPE_USER && targetScope !== SCOPE_PROJECT) {
      return { ok: false, code: 'invalid_scope', message: t('main.skills.authoring.chooseScope', 'Choose Personal or This project.') };
    }

    const editing = editingId ? parseSkillId(editingId) : null;
    if (editingId && (!editing || editing.scope === SCOPE_BUNDLED || editing.scope !== targetScope)) {
      return { ok: false, code: 'invalid_edit', message: t('main.skills.authoring.invalidEdit', 'That skill cannot be edited in this scope.') };
    }

    const existingEntries = collectCollisionEntries(skillService, { authority, fsImpl });
    const refused = (errors) => ({
      ok: false,
      code: 'validation_failed',
      errors,
      message: Object.values(errors)[0] || t('main.skills.authoring.checkFields', 'Check the highlighted fields.'),
    });
    let validated = validateSkillDraft(draft, { existingEntries, editingId });
    // An edit is judged below, together with the header that the file has.
    if (!editing && !validated.ok) return refused(validated.errors);

    const rootPath = resolveScopeRoot(skillService, targetScope, authority);
    if (!rootPath) {
      return { ok: false, code: 'scope_unavailable', message: t('main.skills.authoring.noProjectFolder', 'This project does not have a folder yet.') };
    }
    try {
      assertRealScopeRoot(targetScope, rootPath, fsImpl);
      createScopeFolder(rootPath, { project: targetScope === SCOPE_PROJECT });
    } catch (error) {
      return { ok: false, code: error.code || 'unsafe_path', message: error.message };
    }

    const realRoot = fsImpl.realpathSync(rootPath);
    const slug = editing ? editing.slug : validated.draft.command;
    const skillDir = path.join(realRoot, ...slug.split('/'));
    if (!isInsideRoot(realRoot, skillDir)) {
      return { ok: false, code: 'unsafe_path', message: t('main.skills.authoring.invalidId', 'Skill identifier is invalid.') };
    }
    const skillFile = path.join(skillDir, SKILL_FILENAME);

    try {
      assertNoSymlinkSegments(realRoot, skillFile, fsImpl);
    } catch (error) {
      return { ok: false, code: error.code || 'unsafe_path', message: error.message };
    }

    if (editing) {
      if (!fsImpl.existsSync(skillFile)) {
        return { ok: false, code: 'not_found', message: t('main.skills.authoring.notFound', 'That skill file is no longer on disk.') };
      }
      const originalMarkdown = fsImpl.readFileSync(skillFile, 'utf8');
      const currentDigest = sha256Hex(originalMarkdown);
      if (!expectedDigest || currentDigest !== expectedDigest) {
        return {
          ok: false,
          code: 'changed',
          message: t('main.skills.authoring.editedElsewhere', 'This skill file was edited outside Jenny. Reload it before saving.'),
        };
      }
      validated = validateSkillDraft(draft, { existingEntries, editingId, originalMarkdown });
      if (!validated.ok) return refused(validated.errors);
    } else if (fsImpl.existsSync(skillDir) && fsImpl.readdirSync(skillDir).length > 0) {
      // Whatever is in the folder would become part of the new skill (JB-698).
      const existsMsg = fsImpl.existsSync(skillFile)
        ? t('main.skills.authoring.existsAtPath', 'A skill already exists at {slug}/SKILL.md.', { slug })
        : t('main.skills.authoring.folderExists', 'The folder {slug} already exists there and holds other files. Pick another command.', { slug });
      return {
        ok: false,
        code: 'exists',
        errors: { command: existsMsg },
        message: existsMsg,
      };
    }

    const priorCount = countSkillsInScopeDir(realRoot, fsImpl);
    fsImpl.mkdirSync(skillDir, { recursive: true });
    const tmpFile = path.join(skillDir, `.SKILL.md.tmp.${crypto.randomBytes(6).toString('hex')}`);
    try {
      fsImpl.writeFileSync(tmpFile, validated.markdown, { encoding: 'utf8', mode: 0o600 });
      fsImpl.renameSync(tmpFile, skillFile);
    } catch (error) {
      try { fsImpl.unlinkSync(tmpFile); } catch (_e) { /* noop */ }
      return { ok: false, code: 'write_failed', message: error?.message || 'Could not write SKILL.md.' };
    }

    const currentSettings = skillService._getSettings();
    let scopeActivated = false;
    if (targetScope === SCOPE_USER && currentSettings.userEnabled !== true) {
      skillService.configService.updateSkillsSettings({ userEnabled: true });
      scopeActivated = true;
    } else if (targetScope === SCOPE_PROJECT && currentSettings.projectEnabled !== true) {
      skillService.configService.updateSkillsSettings({ projectEnabled: true });
      scopeActivated = true;
    }

    const state = skillService.refreshState({ emit: true, force: true, reason: 'skill_saved' });
    const savedId = `${targetScope}/${slug}`;
    const savedEntry = (state.entries || []).find((entry) => entry.id === savedId) || {
      id: savedId,
      scope: targetScope,
      name: validated.draft.name,
      command: validated.draft.command,
      description: validated.draft.description,
      autoIndex: validated.draft.autoIndex,
      path: skillFile,
    };
    return {
      ok: true,
      skill: savedEntry,
      state,
      scopeActivated,
      priorSkillsInScope: scopeActivated ? priorCount : 0,
    };
  }

  function remove({ id, authority } = {}) {
    assertAllowed();
    pruneExpiredUndos();
    const parsed = parseSkillId(id);
    if (!parsed) return { ok: false, code: 'invalid_id', message: t('main.skills.authoring.invalidId', 'Skill identifier is invalid.') };
    if (parsed.scope === SCOPE_BUNDLED) {
      return { ok: false, code: 'read_only', message: t('main.skills.authoring.bundledNoDelete', 'Bundled skills cannot be deleted.') };
    }
    if (parsed.scope !== SCOPE_USER && parsed.scope !== SCOPE_PROJECT) {
      return { ok: false, code: 'invalid_scope', message: t('main.skills.authoring.unknownScope', 'Unknown skill scope.') };
    }
    const rootPath = resolveScopeRoot(skillService, parsed.scope, authority);
    let realRoot;
    try {
      realRoot = assertRealScopeRoot(parsed.scope, rootPath, fsImpl);
    } catch (error) {
      return { ok: false, code: error.code || 'unsafe_path', message: error.message };
    }
    const skillDir = path.join(realRoot, ...parsed.slug.split('/'));
    if (!isInsideRoot(realRoot, skillDir)) {
      return { ok: false, code: 'unsafe_path', message: t('main.skills.authoring.invalidId', 'Skill identifier is invalid.') };
    }
    const skillFile = path.join(skillDir, SKILL_FILENAME);
    try {
      assertNoSymlinkSegments(realRoot, skillFile, fsImpl);
      assertNoNestedSymlinks(skillDir, fsImpl);
    } catch (error) {
      return { ok: false, code: error.code || 'unsafe_path', message: error.message };
    }
    if (!fsImpl.existsSync(skillDir) || !fsImpl.existsSync(skillFile)) {
      return { ok: false, code: 'not_found', message: t('main.skills.authoring.alreadyGone', 'That skill is already gone.') };
    }
    let displayName = path.basename(skillDir);
    try {
      const { frontmatter } = splitFrontmatter(fsImpl.readFileSync(skillFile, 'utf8'));
      displayName = parseFrontmatter(frontmatter).name || displayName;
    } catch (_err) { /* keep folder name */ }

    const token = crypto.randomBytes(12).toString('hex');
    const stageParent = undoBaseDir();
    fsImpl.mkdirSync(stageParent, { recursive: true });
    const stagedDir = path.join(stageParent, token);
    try {
      moveDir(skillDir, stagedDir);
    } catch (error) {
      return { ok: false, code: 'delete_failed', message: error?.message || 'Could not remove that skill.' };
    }
    undoEntries.set(token, {
      token,
      id: `${parsed.scope}/${parsed.slug}`,
      scope: parsed.scope,
      name: displayName,
      originalDir: skillDir,
      realRoot,
      stagedDir,
      deletedAt: now(),
    });
    pruneExpiredUndos();
    const state = skillService.refreshState({ emit: true, force: true, reason: 'skill_deleted' });
    return { ok: true, id: `${parsed.scope}/${parsed.slug}`, name: displayName, undoToken: token, state };
  }

  function undoDelete({ undoToken } = {}) {
    assertAllowed();
    pruneExpiredUndos();
    const token = normalizeString(undoToken);
    const entry = token ? undoEntries.get(token) : null;
    if (!entry || !fsImpl.existsSync(entry.stagedDir)) {
      undoEntries.delete(token);
      return { ok: false, code: 'expired', message: t('main.skills.authoring.undoExpired', 'Undo is no longer available for that skill.') };
    }
    try {
      assertRealScopeRoot(entry.scope, entry.realRoot, fsImpl);
      assertNoSymlinkSegments(entry.realRoot, entry.originalDir, fsImpl);
    } catch (error) {
      return { ok: false, code: error.code || 'unsafe_path', message: error.message };
    }
    if (fsImpl.existsSync(entry.originalDir)) {
      return { ok: false, code: 'exists', message: t('main.skills.authoring.folderOccupied', 'Another skill already exists at that folder.') };
    }
    fsImpl.mkdirSync(path.dirname(entry.originalDir), { recursive: true });
    try {
      moveDir(entry.stagedDir, entry.originalDir);
    } catch (error) {
      return { ok: false, code: 'restore_failed', message: error?.message || 'Could not restore that skill.' };
    }
    undoEntries.delete(token);
    const state = skillService.refreshState({ emit: true, force: true, reason: 'skill_restored' });
    return { ok: true, id: entry.id, name: entry.name, state };
  }

  function dispose() {
    disposed = true;
    for (const item of undoEntries.values()) removeDirSafe(item.stagedDir);
    undoEntries.clear();
  }

  return {
    readForEdit,
    save,
    remove,
    undoDelete,
    dispose,
  };
}

module.exports = {
  countExtraFilesInSkillDir,
  countSkillsInScopeDir,
  createSkillAuthoringManager,
};
