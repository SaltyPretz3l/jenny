'use strict';
// new-test-file: the Instructions dialog's data side (renderer-instructions-sources.js) is a new renderer surface (row 206 wave 7, C36)

/* What shapes Jenny's answers in this chat: the rows the Instructions dialog lists (agentj.md, the BOOTSTRAP files, the
   personality, the workspace manifest and each skill in use), each with its size, and the write of agentj.md. Pure: fake
   bridges, no DOM. */

const test = require('node:test');
const assert = require('node:assert/strict');

const sources = require('../renderer/features/renderer-instructions-sources.js');

const CHAT = { sessionId: 's1', projectId: 'p1', displayPath: 'D:\\Work\\jenny' };
const NAMES = { agentj: 'agentj.md', agents_md: 'AGENTS.md', bootstrap_identity: 'BOOTSTRAP/IDENTITY.md', bootstrap_soul: 'BOOTSTRAP/SOUL.md', bootstrap_user: 'BOOTSTRAP/USER.md' };
const FINGERPRINT = 'a'.repeat(64);

const okRead = (file, text, extra = {}) => ({
  schema_version: 1, ok: true, session_id: 's1', file, name: NAMES[file], text, truncated: false,
  size_bytes: Buffer.byteLength(text), max_bytes: file === 'agentj' || file === 'agents_md' ? 8192 : 24576, modified_at: '2026-12-01T10:00:00.000Z', fingerprint: FINGERPRINT, ...extra,
});
const failRead = (reason) => ({ schema_version: 1, ok: false, reason });

function fakeApi(files, calls = []) {
  return {
    getInstructionFile: async (request) => {
      calls.push(request);
      const answer = files[request.file];
      if (answer instanceof Error) throw answer;
      return answer || failRead('file_missing');
    },
  };
}

function fakePreview(categories) {
  return {
    latest: () => ({ data: { raw: true }, at: 1 }),
    project: () => ({ detail: categories ? { categories, notLoaded: { tokens: 0, items: [] } } : null }),
  };
}

const instructionsCategory = (items) => ({ key: 'instructions', tokens: 300, items });
const skillsCategory = (items) => ({ key: 'skills', tokens: 100, items });

function deps(over = {}) {
  return {
    chatWorkspaceApi: fakeApi({ agentj: okRead('agentj', 'x'.repeat(4400)), bootstrap_soul: okRead('bootstrap_soul', 'soul text') }),
    personalityApi: { getState: async () => ({ files: { personality: { body: 'Warm and direct.', chars: 16, oversized: false } } }) },
    skillsApi: { getState: async () => ({ entries: [] }) },
    contextPreview: fakePreview([
      instructionsCategory([{ id: 'workspace_instructions', name: 'agentj.md', tokens: 1100 }, { id: 'workspace_manifest', name: 'Workspace manifest', tokens: 240 }]),
      skillsCategory([{ id: 'bundled/pdf', name: 'pdf', tokens: 60 }]),
    ]),
    ...over,
  };
}

test('lists agentj.md, the BOOTSTRAP files that exist, the personality, the manifest and the skills, in that order, with sizes', async () => {
  const calls = [];
  const d = deps({ chatWorkspaceApi: fakeApi({ agentj: okRead('agentj', 'x'.repeat(4400)), bootstrap_soul: okRead('bootstrap_soul', 'soul text') }, calls) });
  const result = await sources.loadInstructionSources(d, CHAT);
  assert.equal(result.folder, 'present');
  assert.deepEqual(result.rows.map((row) => row.kind), ['file', 'file', 'personality', 'manifest', 'skill']);
  assert.deepEqual(result.rows.map((row) => row.label), ['agentj.md', 'BOOTSTRAP/SOUL.md', "Jenny's personality", 'Workspace manifest', 'pdf']);
  assert.deepEqual(result.rows.map((row) => row.tokens), [1100, Math.ceil('soul text'.length / 4), 4, 240, 60]);
  assert.equal(result.count, 5);
  assert.equal(result.note, '', 'a chat with a folder has no list note');
  assert.deepEqual(result.rows.map((row) => row.group), ['folder', 'folder', 'jenny', 'context', 'context']);
  assert.equal(calls.length, 5, 'one read per instruction file');
  assert.deepEqual(calls.map((call) => call.file).sort(), ['agentj', 'agents_md', 'bootstrap_identity', 'bootstrap_soul', 'bootstrap_user']);
  assert.ok(calls.every((call) => call.schema_version === 1 && call.session_id === 's1'));
  const agentj = result.rows[0];
  assert.equal(agentj.file, 'agentj');
  assert.equal(agentj.name, 'agentj.md');
  assert.equal(agentj.data.fingerprint, FINGERPRINT);
  assert.equal(result.rows[2].data.body, 'Warm and direct.');
});

test('agentj.md without a preview item is sized from its text', async () => {
  const d = deps({ contextPreview: fakePreview(null) });
  const result = await sources.loadInstructionSources(d, CHAT);
  assert.equal(result.rows[0].tokens, 1100);
  assert.deepEqual(result.rows.map((row) => row.kind), ['file', 'file', 'personality']);
});

test('a missing agentj.md is a muted, selectable row that says so', async () => {
  const d = deps({ chatWorkspaceApi: fakeApi({}) });
  const result = await sources.loadInstructionSources(d, CHAT);
  const row = result.rows[0];
  assert.equal(row.file, 'agentj');
  assert.equal(row.missing, true);
  assert.equal(row.disabled, false);
  assert.equal(row.label, 'No agentj.md in this folder');
  assert.equal(row.name, 'agentj.md');
  assert.equal(result.rows.some((r) => r.file && r.file !== 'agentj'), false, 'a missing BOOTSTRAP file is not listed');
  assert.equal(result.folder, 'present');
});

test('a refused file is listed and disabled with its reason', async () => {
  const d = deps({ chatWorkspaceApi: fakeApi({ agentj: failRead('file_refused'), bootstrap_user: failRead('file_refused') }) });
  const result = await sources.loadInstructionSources(d, CHAT);
  const refused = result.rows.filter((row) => row.kind === 'file');
  assert.deepEqual(refused.map((row) => row.label), ['agentj.md', 'BOOTSTRAP/USER.md']);
  assert.ok(refused.every((row) => row.disabled === true && row.title === 'Jenny cannot read this file.' && !row.missing));
});

test('a chat with no folder gives a list note instead of a row, and count stays the number of rows', async () => {
  const d = deps({ chatWorkspaceApi: fakeApi({ agentj: failRead('no_workspace') }) });
  const result = await sources.loadInstructionSources(d, CHAT);
  assert.equal(result.folder, 'none');
  assert.equal(result.rows.filter((row) => row.kind === 'file').length, 0);
  assert.equal(result.rows.some((row) => row.kind === 'note'), false);
  assert.equal(result.note, 'This chat has no folder, so it has no instruction files.');
  assert.deepEqual(result.rows.map((row) => row.kind), ['personality', 'manifest', 'skill']);
  assert.equal(result.count, 3);
  const bare = await sources.loadInstructionSources(deps({ chatWorkspaceApi: fakeApi({ agentj: failRead('no_workspace') }), personalityApi: null, contextPreview: fakePreview(null) }), CHAT);
  assert.deepEqual([bare.rows, bare.count, bare.note === result.note], [[], 0, true]);
});

test('a skill names its source from the id prefix, else from the skills list, else says nothing', async () => {
  const d = deps({
    contextPreview: fakePreview([skillsCategory([
      { id: 'bundled/pdf', name: 'pdf', tokens: 60 }, { id: 'user/notes', name: 'notes', tokens: 40 }, { id: 'project/lint', name: 'lint', tokens: 20 },
      { id: 'Inline One', name: 'Inline One', tokens: 10 }, { id: 'Unknown One', name: 'Unknown One', tokens: 5 },
    ])]),
    skillsApi: { getState: async () => ({ entries: [{ name: 'Inline One', scope: 'project' }, { name: 'other', scope: 'user' }] }) },
  });
  const result = await sources.loadInstructionSources(d, CHAT);
  const skills = result.rows.filter((row) => row.kind === 'skill');
  assert.deepEqual(skills.map((row) => [row.label, row.data.source]), [['pdf', 'bundled'], ['notes', 'user'], ['lint', 'project'], ['Inline One', 'project'], ['Unknown One', '']]);
  assert.deepEqual(skills.map((row) => row.tokens), [60, 40, 20, 10, 5]);
});

test('the skills list is read only when an inline skill needs it', async () => {
  let reads = 0;
  const d = deps({ skillsApi: { getState: async () => { reads += 1; return { entries: [] }; } } });
  await sources.loadInstructionSources(d, CHAT);
  assert.equal(reads, 0);
});

test('a source that fails leaves its rows out and the load never throws', async () => {
  const d = deps({
    chatWorkspaceApi: fakeApi({ agentj: new Error('boom'), bootstrap_soul: okRead('bootstrap_soul', 'soul') }),
    personalityApi: { getState: async () => { throw new Error('nope'); } },
    contextPreview: { latest: () => { throw new Error('no preview'); }, project: () => null },
    skillsApi: null,
  });
  const result = await sources.loadInstructionSources(d, CHAT);
  assert.deepEqual(result.rows.map((row) => row.label), ['BOOTSTRAP/SOUL.md']);
  const none = await sources.loadInstructionSources({}, CHAT);
  assert.deepEqual(none.rows, []);
  assert.equal(none.folder, 'unknown');
  assert.equal(none.count, 0);
});

test('writeAgentj sends the read fingerprint and says unavailable without a write method', async () => {
  const sent = [];
  const api = { writeInstructionFile: async (request) => { sent.push(request); return { ok: true, file: 'agentj', name: 'agentj.md', size_bytes: 3, max_bytes: 8192, modified_at: '2026-12-05T10:00:00.000Z', fingerprint: 'b'.repeat(64), created: false }; } };
  assert.equal(sources.canWrite({ chatWorkspaceApi: api }), true);
  const result = await sources.writeAgentj({ chatWorkspaceApi: api }, CHAT, { text: 'abc', fingerprint: FINGERPRINT });
  assert.equal(result.ok, true);
  assert.deepEqual(sent, [{ schema_version: 1, session_id: 's1', file: 'agentj', text: 'abc', fingerprint: FINGERPRINT }]);
  assert.equal(sources.canWrite({ chatWorkspaceApi: {} }), false);
  assert.equal(sources.canWrite({}), false);
  assert.deepEqual(await sources.writeAgentj({ chatWorkspaceApi: {} }, CHAT, { text: 'a', fingerprint: null }), { ok: false, reason: 'unavailable' });
  const thrown = await sources.writeAgentj({ chatWorkspaceApi: { writeInstructionFile: async () => { throw new Error('x'); } } }, CHAT, { text: 'a', fingerprint: null });
  assert.equal(thrown.ok, false);
});

test('utf8Bytes counts bytes, not characters', () => {
  assert.equal(sources.utf8Bytes('abc'), 3);
  assert.equal(sources.utf8Bytes('é'), 2);
  assert.equal(sources.utf8Bytes('€'), 3);
  assert.equal(sources.utf8Bytes('😀'), 4);
  assert.equal(sources.utf8Bytes(''), 0);
});

test('reloadFileRow re-reads one file, and withSavedText turns a write into the row it left', async () => {
  const api = fakeApi({ agentj: okRead('agentj', 'fresh') });
  const row = await sources.reloadFileRow({ chatWorkspaceApi: api }, CHAT, 'agentj');
  assert.equal(row.data.text, 'fresh');
  assert.equal(row.tokens, 2);
  assert.equal(await sources.reloadFileRow({ chatWorkspaceApi: fakeApi({ agentj: new Error('x') }) }, CHAT, 'agentj'), null);
  const missing = await sources.reloadFileRow({ chatWorkspaceApi: fakeApi({}) }, CHAT, 'agentj');
  assert.equal(missing.missing, true);
  const saved = sources.withSavedText(missing, 'hello world', { ok: true, size_bytes: 11, modified_at: '2026-12-05T10:00:00.000Z', fingerprint: 'c'.repeat(64) });
  assert.equal(saved.missing, undefined);
  assert.equal(saved.label, 'agentj.md');
  assert.equal(saved.data.text, 'hello world');
  assert.equal(saved.data.fingerprint, 'c'.repeat(64));
  assert.equal(saved.data.truncated, false);
  assert.equal(saved.tokens, 3);
  assert.equal(saved.group, 'folder', 'a first save keeps the row in the Folder group');
  assert.equal(row.group, 'folder');
  assert.equal(missing.group, 'folder');
});

test('with no agentj.md and an AGENTS.md, the missing agentj row is followed by a read-only AGENTS.md row sized from the fallback preview item', async () => {
  const d = deps({
    chatWorkspaceApi: fakeApi({ agents_md: okRead('agents_md', 'Run the tests.') }),
    contextPreview: fakePreview([instructionsCategory([{ id: 'workspace_instructions_fallback', name: 'AGENTS.md', tokens: 777 }])]),
  });
  const result = await sources.loadInstructionSources(d, CHAT);
  const files = result.rows.filter((row) => row.kind === 'file');
  assert.deepEqual(files.map((row) => row.id), ['file:agentj', 'file:agents_md']);
  assert.equal(files[0].missing, true, 'agentj.md stays a missing row with its Create action');
  const agents = files[1];
  assert.deepEqual([agents.file, agents.name, agents.label, agents.group, agents.disabled], ['agents_md', 'AGENTS.md', 'AGENTS.md', 'folder', false]);
  assert.equal(agents.tokens, 777);
  assert.equal(agents.data.text, 'Run the tests.');
  assert.equal(agents.data.max_bytes, 8192);
  assert.equal(result.count, result.rows.length);
  // Without the preview item the row is sized from its text like any other file.
  const plain = await sources.loadInstructionSources(deps({ chatWorkspaceApi: fakeApi({ agents_md: okRead('agents_md', 'Run the tests.') }), contextPreview: fakePreview(null) }), CHAT);
  assert.equal(plain.rows.find((row) => row.file === 'agents_md').tokens, Math.ceil('Run the tests.'.length / 4));
});

test('an AGENTS.md row appears only when agentj.md is missing and AGENTS.md reads ok', async () => {
  const both = await sources.loadInstructionSources(deps({ chatWorkspaceApi: fakeApi({ agentj: okRead('agentj', 'mine'), agents_md: okRead('agents_md', 'theirs') }) }), CHAT);
  assert.equal(both.rows.some((row) => row.file === 'agents_md'), false, 'Jenny does not read AGENTS.md when agentj.md exists');
  assert.equal(both.rows.find((row) => row.file === 'agentj').missing, undefined);
  const neither = await sources.loadInstructionSources(deps({ chatWorkspaceApi: fakeApi({}) }), CHAT);
  assert.equal(neither.rows.some((row) => row.file === 'agents_md'), false);
  const refused = await sources.loadInstructionSources(deps({ chatWorkspaceApi: fakeApi({ agents_md: failRead('file_refused') }) }), CHAT);
  assert.equal(refused.rows.some((row) => row.file === 'agents_md'), false, 'a refused AGENTS.md is not listed');
  const noFolder = await sources.loadInstructionSources(deps({ chatWorkspaceApi: fakeApi({ agentj: failRead('no_workspace'), agents_md: okRead('agents_md', 'x') }) }), CHAT);
  assert.equal(noFolder.rows.some((row) => row.file === 'agents_md'), false);
});
