const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ElectronSessionStore } = require('../services/backend/electron-session-store');
const {
  EXPORT_FORMAT_VERSION,
  SESSION_IMPORT_ERROR_CODES,
  exportSession,
  importSession,
} = require('../services/backend/session-export-import');
const E = require('../services/backend/session-message-envelope');
const F = require('./helpers/session-mail-fixtures');
const {
  MAX_IMAGE_SIZE_BYTES,
} = require('../services/attachment-asset-store');

function assertSessionImportError(fn, { code, reason }) {
  assert.throws(fn, (error) => {
    assert.equal(error.name, 'SessionImportError');
    assert.equal(error.code, code);
    assert.equal(error.reason, reason);
    assert.equal(typeof error.message, 'string');
    assert.ok(error.message.length > 0);
    return true;
  });
}

function createMockSessionStore(sessions = {}) {
  const store = {
    _sessions: { ...sessions },
    getSession(sessionId) {
      return store._sessions[sessionId] || null;
    },
    _read() {
      return { schema_version: 3, sessions: { ...store._sessions } };
    },
    _write(payload) {
      store._sessions = { ...(payload.sessions || {}) };
    },
    _toSummary(session) {
      return {
        id: session.id,
        title: session.title,
        message_count: (session.messages || []).length,
        branch_origin: session.branch_origin || null,
      };
    },
  };
  return store;
}

function createMockShadowStore(sessions = {}) {
  const store = {
    _sessions: { ...sessions },
    getSession(sessionId) {
      return store._sessions[sessionId] || null;
    },
    _read() {
      return { schema_version: 3, sessions: { ...store._sessions } };
    },
    _write(payload) {
      store._sessions = { ...(payload.sessions || {}) };
    },
  };
  return store;
}

describe('exportSession', () => {
  for (const includeTurnEvents of [false, true]) {
    it(`redacts every exported text surface and re-imports media (turn events: ${includeTurnEvents})`, (t) => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-export-secrets-'));
      t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
      const assetPath = path.join(directory, 'image.png');
      const bytes = Buffer.from('synthetic media bytes');
      fs.writeFileSync(assetPath, bytes);
      const secrets = {
        title: 'sk-proj-TESTsecretvalue1234',
        content: 'Bearer abcdefghijklmnop1234',
        reasoning: `ghp_${'R'.repeat(24)}`,
        arguments: 'supersecretvalue',
        result: 'tok_RESULTsecretvalue1234',
        provenance: 'pk_PROVENANCEsecretvalue1234',
        event: 'Bearer EVENTsecretvalue1234',
      };
      const session = {
        id: 'sess_secrets', title: secrets.title,
        created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T01:00:00Z',
        messages: [
          {
            id: 'msg_user', role: 'user', content: secrets.content,
            attachments: [{
              id: 'image_1', kind: 'image', displayName: 'image.png', mimeType: 'image/png',
              assetPath, provenance: { prompt: secrets.provenance },
            }],
          },
          { id: 'msg_assistant', role: 'assistant', content: 'Done', reasoning: secrets.reasoning },
          {
            id: 'msg_call', role: 'assistant', kind: 'tool_use', content: '',
            tool_call: { call_id: 'call_1', tool_name: 'example', arguments: `api_key=${secrets.arguments}` },
          },
          {
            id: 'msg_result', role: 'tool', kind: 'tool_result', content: '',
            tool_result: { call_id: 'call_1', tool_name: 'example', summary: secrets.result },
          },
        ],
        turn_events: [{ kind: 'tool_result', payload: { summary: secrets.event } }],
        turn_event_log_version: 1,
      };
      const original = JSON.stringify(session);
      const store = createMockSessionStore({ sess_secrets: session });
      const attachmentStore = {
        resolveSafePath() { return assetPath; },
        saveImageBufferSync(buffer) {
          assert.deepEqual(buffer, bytes);
          return { assetPath };
        },
      };
      const json = includeTurnEvents
        ? exportSession(store, session.id, attachmentStore, { includeTurnEvents: true })
        : exportSession(store, session.id, attachmentStore);
      const survivingSurfaces = Object.entries(secrets)
        .filter(([, secret]) => json.includes(secret)).map(([surface]) => surface);
      assert.deepEqual(survivingSurfaces, [], 'raw secrets must not survive export');
      assert.ok(json.includes('api_key=[redacted:secret]'));
      const exported = JSON.parse(json).session;
      assert.equal(exported.title, '[redacted:secret]');
      assert.equal(exported.messages[0].attachments[0].provenance.prompt, '[redacted:secret]');
      assert.equal(exported.messages[0].attachments[0]._exportedData, bytes.toString('base64'));
      assert.equal(Object.hasOwn(exported, 'turn_events'), includeTurnEvents);
      if (includeTurnEvents) assert.equal(exported.turn_events[0].payload.summary, '[redacted:secret]');
      assert.equal(JSON.stringify(session), original, 'export must not modify persisted state');
      const result = importSession(store, json, attachmentStore);
      const imported = store.getSession(result.id);
      assert.equal(result.message_count, session.messages.length);
      assert.equal(imported.messages[0].content, '[redacted:secret]');
      assert.equal(imported.messages[0].attachments[0].assetPath, assetPath);
    });
  }

  it('returns null for nonexistent session', () => {
    const store = createMockSessionStore();
    assert.equal(exportSession(store, 'nonexistent'), null);
  });

  it('exports session as JSON with format header', () => {
    const store = createMockSessionStore({
      sess_1: {
        id: 'sess_1',
        title: 'Test Chat',
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T01:00:00Z',
        preferred_model: 'claude-opus-4-6',
        reasoning_effort: 'default',
        conversation_mode: 'chat',
        context_preferences: { history_scope: 'session', include_personality: true, include_memory: true, include_git_context: true },
        lockdown: true,
        messages: [
          { id: 'msg_1', role: 'user', content: 'Hello', attachments: [] },
          { id: 'msg_2', role: 'assistant', content: 'Hi there!', attachments: [] },
        ],
      },
    });
    const json = exportSession(store, 'sess_1');
    assert.ok(json);
    const parsed = JSON.parse(json);
    assert.equal(parsed.format, 'jenny-session-export');
    assert.equal(parsed.session.lockdown, true, 'lockdown travels with the export');
    assert.equal(parsed.format_version, 1, 'a transcript without context rows stays format 1 (importable by older builds)');
    assert.equal(EXPORT_FORMAT_VERSION, 2, 'a format-1 reader would coerce role:context rows to assistant text');
    assert.equal(parsed.session.title, 'Test Chat');
    assert.equal(parsed.session.messages.length, 2);
  });

  it('exports branch metadata for transparency', () => {
    const store = createMockSessionStore({
      sess_branch: {
        id: 'sess_branch',
        title: 'Branch Chat',
        created_at: '2026-05-12T12:00:00.000Z',
        updated_at: '2026-05-12T12:05:00.000Z',
        branch_origin: {
          source_session_id: 'sess_parent',
          source_message_id: 'msg_parent',
          source_title: 'Parent Chat',
          created_at: '2026-05-12T12:00:00.000Z',
        },
        messages: [
          { id: 'msg_1', role: 'user', content: 'Hello', attachments: [] },
        ],
      },
    });

    const parsed = JSON.parse(exportSession(store, 'sess_branch'));
    assert.deepEqual(parsed.session.branch_origin, {
      source_session_id: 'sess_parent',
      source_message_id: 'msg_parent',
      source_title: 'Parent Chat',
      created_at: '2026-05-12T12:00:00.000Z',
    });
  });

  it('exports normalized message reactions', () => {
    const store = createMockSessionStore({
      sess_reactions: {
        id: 'sess_reactions',
        title: 'Reaction Chat',
        created_at: '2026-05-12T17:00:00.000Z',
        updated_at: '2026-05-12T17:01:00.000Z',
        messages: [
          {
            id: 'msg_1',
            role: 'assistant',
            content: 'Worth saving',
            attachments: [],
            message_reactions: {
              saved: {
                selected: true,
                updated_at: '2026-05-12T17:01:00.000Z',
              },
            },
          },
        ],
      },
    });

    const parsed = JSON.parse(exportSession(store, 'sess_reactions'));
    assert.deepEqual(parsed.session.messages[0].message_reactions, {
      saved: {
        selected: true,
        updated_at: '2026-05-12T17:01:00.000Z',
      },
    });
  });

  it('does not embed or leak unsafe attachment asset paths', () => {
    const store = createMockSessionStore({
      sess_leak: {
        id: 'sess_leak',
        title: 'Leak Check',
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T01:00:00Z',
        messages: [
          {
            id: 'msg_unsafe',
            role: 'user',
            content: 'look at this',
            attachments: [
              {
                id: 'image_unsafe',
                kind: 'image',
                displayName: 'secret.png',
                mimeType: 'image/png',
                assetPath: __filename,
              },
            ],
          },
        ],
      },
    });
    const attachmentStore = {
      resolveSafePath() {
        return '';
      },
    };

    const parsed = JSON.parse(exportSession(store, 'sess_leak', attachmentStore));
    const exportedAttachment = parsed.session.messages[0].attachments[0];

    assert.equal(Object.prototype.hasOwnProperty.call(exportedAttachment, '_exportedData'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(exportedAttachment, 'assetPath'), false);
  });
});

describe('importSession', () => {
  it('rejects a failed canonical write before mirroring and removes restored attachment files', (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-import-write-failure-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const store = new ElectronSessionStore(path.join(directory, 'sessions.json'), { writeDebounceMs: 0 });
    t.after(() => store.dispose());
    const shadowStore = createMockShadowStore();
    const savedAssetPath = path.join(directory, 'restored.png');
    let importedId;
    const upsertSession = store._backend.upsertSession.bind(store._backend);
    store._backend.upsertSession = (sessionId, session, options) => {
      if (session.title === 'Failed Import (imported)') {
        importedId = sessionId;
        assert.equal(fs.existsSync(savedAssetPath), true);
        return false;
      }
      return upsertSession(sessionId, session, options);
    };
    const attachmentStore = {
      saveImageBufferSync(buffer) {
        fs.writeFileSync(savedAssetPath, buffer);
        return { assetPath: savedAssetPath };
      },
      deleteAssets(assetPaths) {
        assert.deepEqual(assetPaths, [savedAssetPath]);
        for (const assetPath of assetPaths) fs.unlinkSync(assetPath);
      },
    };
    const payload = JSON.stringify({
      format: 'jenny-session-export',
      format_version: 1,
      session: {
        title: 'Failed Import',
        messages: [{
          role: 'user', content: 'image', attachments: [{
            id: 'image', kind: 'image', displayName: 'restored.png',
            _exportedData: Buffer.from('image').toString('base64'), _exportedMime: 'image/png',
          }],
        }],
      },
    });

    assert.throws(() => importSession(store, payload, attachmentStore, { shadowStore }),
      /^Error: session_persist_failed$/);
    assert.ok(importedId);
    assert.equal(store.getSession(importedId), null);
    assert.equal(shadowStore.getSession(importedId), null);
    assert.equal(fs.existsSync(savedAssetPath), false);
  });

  it('keeps a successful canonical import when the shadow write returns false', () => {
    const store = createMockSessionStore();
    const shadowStore = createMockShadowStore();
    shadowStore._write = () => false;
    const payload = JSON.stringify({
      format: 'jenny-session-export',
      format_version: 1,
      session: { title: 'Shadow Failure', messages: [] },
    });

    const result = importSession(store, payload, null, { shadowStore });
    assert.ok(store.getSession(result.id));
    assert.equal(shadowStore.getSession(result.id), null);
  });

  it('throws a structured parse error for invalid JSON', () => {
    const store = createMockSessionStore();
    assertSessionImportError(() => importSession(store, 'not json'), {
      code: SESSION_IMPORT_ERROR_CODES.PARSE_ERROR,
      reason: 'parse_error',
    });
  });

  it('throws a structured format error for wrong format', () => {
    const store = createMockSessionStore();
    assertSessionImportError(() => importSession(store, JSON.stringify({ format: 'wrong' })), {
      code: SESSION_IMPORT_ERROR_CODES.FORMAT_MISMATCH,
      reason: 'format_mismatch',
    });
  });

  it('refuses exports from a newer format version before creating a session', () => {
    const store = createMockSessionStore();
    const payload = JSON.stringify({
      format: 'jenny-session-export',
      format_version: 99,
      session: {
        title: 'Future Export',
        messages: [
          { id: 'msg_1', role: 'user', content: 'Hello from later Jenny' },
        ],
      },
    });

    assertSessionImportError(() => importSession(store, payload), {
      code: SESSION_IMPORT_ERROR_CODES.FORMAT_MISMATCH,
      reason: 'unsupported_format_version',
    });
    assert.deepEqual(store._sessions, {});
  });

  it('imports session and creates new ID', () => {
    const store = createMockSessionStore();
    const payload = JSON.stringify({
      format: 'jenny-session-export',
      format_version: 1,
      session: {
        title: 'Exported Chat',
        lockdown: true,
        messages: [
          { id: 'msg_1', role: 'user', content: 'Hello' },
        ],
      },
    });
    const result = importSession(store, payload);
    assert.ok(result);
    assert.ok(result.id);
    assert.equal(store.getSession(result.id).lockdown, true, 'an exported lockdown is imported');
    assert.ok(result.title.includes('imported'));
    assert.equal(result.message_count, 1);
  });

  it('rejects duplicate message ids before writing sessions or attachment assets', () => {
    for (const ids of [['msg_duplicate', 'msg_duplicate'], [42, '42']]) {
      const store = createMockSessionStore();
      const shadowStore = createMockShadowStore();
      let sessionWrites = 0;
      let assetWrites = 0;
      store._write = (payload) => {
        sessionWrites += 1;
        store._sessions = { ...payload.sessions };
      };
      const attachmentStore = {
        saveImageBufferSync() {
          assetWrites += 1;
          return { assetPath: 'C:/managed/imported.png' };
        },
      };
      const payload = JSON.stringify({
        format: 'jenny-session-export',
        format_version: 1,
        session: {
          messages: ids.map((id) => ({
            id, role: 'user', content: 'image', attachments: [{
              id: 'image', kind: 'image',
              _exportedData: Buffer.from('image').toString('base64'),
              _exportedMime: 'image/png',
            }],
          })),
        },
      });

      assertSessionImportError(() => importSession(store, payload, attachmentStore, { shadowStore }), {
        code: SESSION_IMPORT_ERROR_CODES.FORMAT_MISMATCH,
        reason: 'format_mismatch',
      });
      assert.deepEqual(store._sessions, {});
      assert.deepEqual(shadowStore._sessions, {});
      assert.equal(sessionWrites, 0);
      assert.equal(assetWrites, 0);
    }
  });

  it('imports missing and unique message ids with the existing string normalization', () => {
    const store = createMockSessionStore();
    const ids = [undefined, undefined, '', '', null, 0, false, 'msg_1', 'msg_2', ' msg_1 ', 42];
    const payload = JSON.stringify({
      format: 'jenny-session-export',
      format_version: 1,
      session: { messages: ids.map((id) => ({ id, role: 'user', content: 'Hello' })) },
    });

    const result = importSession(store, payload);
    const messages = store.getSession(result.id).messages;
    assert.equal(messages.length, ids.length);
    assert.equal(new Set(messages.map((message) => message.id)).size, ids.length);
    assert.deepEqual(messages.slice(7).map((message) => message.id), ['msg_1', 'msg_2', ' msg_1 ', '42']);
    assert.ok(messages.slice(0, 7).every((message) => message.id.startsWith('msg_')));
  });

  it('imports exported branch sessions as fresh root sessions without dangling lineage', () => {
    const store = createMockSessionStore();
    const payload = JSON.stringify({
      format: 'jenny-session-export',
      format_version: 1,
      session: {
        title: 'Branch Export',
        branch_origin: {
          source_session_id: 'missing_parent',
          source_message_id: 'msg_parent',
          source_title: 'Parent Chat',
          created_at: '2026-05-12T12:00:00.000Z',
        },
        messages: [
          { id: 'msg_1', role: 'user', content: 'Hello' },
        ],
      },
    });

    const result = importSession(store, payload);
    assert.equal(result.branch_origin, null);
    assert.equal(store.getSession(result.id).branch_origin, null);
  });

  it('imports message reactions through the canonical message normalizer', () => {
    const store = createMockSessionStore();
    const payload = JSON.stringify({
      format: 'jenny-session-export',
      format_version: 1,
      session: {
        title: 'Reaction Export',
        messages: [
          {
            id: 'msg_1',
            role: 'assistant',
            content: 'Worth saving',
            messageReactions: {
              saved: {
                selected: true,
                updatedAt: '2026-05-12T12:01:00-05:00',
              },
              unknown: {
                selected: true,
                updated_at: '2026-05-12T17:02:00.000Z',
              },
            },
          },
        ],
      },
    });

    const result = importSession(store, payload);
    const imported = store.getSession(result.id);

    assert.deepEqual(imported.messages[0].message_reactions, {
      saved: {
        selected: true,
        updated_at: '2026-05-12T17:01:00.000Z',
      },
    });
  });

  it('strips imported attachment asset paths when exported bytes are absent', () => {
    const store = createMockSessionStore();
    const payload = JSON.stringify({
      format: 'jenny-session-export',
      format_version: 1,
      session: {
        title: 'Unsafe Attachment Import',
        messages: [
          {
            id: 'msg_unsafe_attachment',
            role: 'user',
            content: 'see attached',
            attachments: [
              {
                id: 'image_unsafe',
                kind: 'image',
                displayName: 'unsafe.png',
                mimeType: 'image/png',
                assetPath: 'C:/Users/Jenny/private/unsafe.png',
              },
            ],
          },
        ],
      },
    });

    const result = importSession(store, payload, {
      saveImageBufferSync() {
        throw new Error('save should not be called without exported bytes');
      },
    });

    const imported = store.getSession(result.id);
    assert.deepEqual(imported.messages[0].attachments, []);
  });

  it('rejects oversized exported attachment payloads before decoding', () => {
    const store = createMockSessionStore();
    const oversizedEncoded = 'A'.repeat(Math.ceil((MAX_IMAGE_SIZE_BYTES + 1) / 3) * 4 + 4);
    let saveCalled = false;
    const payload = JSON.stringify({
      format: 'jenny-session-export',
      format_version: 1,
      session: {
        title: 'Oversized Attachment Import',
        messages: [
          {
            id: 'msg_oversized_attachment',
            role: 'user',
            content: 'large attachment',
            attachments: [
              {
                id: 'image_oversized',
                kind: 'image',
                displayName: 'oversized.png',
                _exportedData: oversizedEncoded,
                _exportedMime: 'image/png',
              },
            ],
          },
        ],
      },
    });
    const attachmentStore = {
      saveImageBufferSync() {
        saveCalled = true;
        return { assetPath: 'C:/managed/oversized.png' };
      },
    };

    assertSessionImportError(() => importSession(store, payload, attachmentStore), {
      code: SESSION_IMPORT_ERROR_CODES.ATTACHMENT_FAILED,
      reason: 'attachment_failed',
    });
    assert.equal(saveCalled, false);
    assert.deepEqual(store._sessions, {});
  });

  it('exports and re-imports managed audio attachments', () => {
    const store = createMockSessionStore({
      sess_audio: {
        id: 'sess_audio',
        title: 'Voice Chat',
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T01:00:00Z',
        preferred_model: 'gemma4:e4b',
        reasoning_effort: 'default',
        conversation_mode: 'chat',
        context_preferences: { history_scope: 'session', include_personality: true, include_memory: true, include_git_context: true },
        messages: [
          {
            id: 'msg_voice',
            role: 'user',
            content: 'hello from voice',
            attachments: [
              {
                id: 'audio_1',
                kind: 'audio',
                displayName: 'voice.webm',
                mimeType: 'audio/webm',
                sizeBytes: 4,
                durationMs: 3200,
                assetPath: __filename,
                sourceKind: 'microphone',
                transcriptText: 'hello from voice',
                transcriptStatus: 'complete',
                transcriptLanguage: 'en',
              },
            ],
          },
        ],
      },
    });

    const exported = exportSession(store, 'sess_audio', {
      resolveSafePath() {
        return __filename;
      },
    });
    assert.ok(exported);
    const parsed = JSON.parse(exported);
    assert.equal(parsed.session.messages[0].attachments[0].kind, 'audio');
    assert.match(parsed.session.messages[0].attachments[0]._exportedData, /^[A-Za-z0-9+/=]+$/);

    const attachmentStore = {
      saveAudioBufferSync(buffer, options = {}) {
        assert.ok(Buffer.isBuffer(buffer));
        return {
          assetPath: 'C:/managed/imported-audio.webm',
          durationMs: options.durationMs,
        };
      },
    };
    const result = importSession(store, exported, attachmentStore);

    assert.ok(result);
    const importedSession = store.getSession(result.id);
    assert.equal(importedSession.messages[0].attachments[0].kind, 'audio');
    assert.equal(importedSession.messages[0].attachments[0].assetPath, 'C:/managed/imported-audio.webm');
    assert.equal(importedSession.messages[0].attachments[0].transcriptText, 'hello from voice');
  });

  it('exports and re-imports assistant reply wav attachments', () => {
    const store = createMockSessionStore({
      sess_tts: {
        id: 'sess_tts',
        title: 'Reply Audio',
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T01:00:00Z',
        preferred_model: 'gemma4:e4b',
        reasoning_effort: 'default',
        conversation_mode: 'chat',
        context_preferences: { history_scope: 'session', include_personality: true, include_memory: true, include_git_context: true },
        messages: [
          {
            id: 'msg_reply',
            role: 'assistant',
            content: 'Here is your narrated reply.',
            attachments: [
              {
                id: 'audio_tts_1',
                kind: 'audio',
                displayName: 'Assistant Reply.wav',
                mimeType: 'audio/wav',
                sizeBytes: 8,
                durationMs: 2100,
                assetPath: __filename,
                sourceKind: 'assistant_tts',
              },
            ],
          },
        ],
      },
    });

    const exported = exportSession(store, 'sess_tts', {
      resolveSafePath() {
        return __filename;
      },
    });
    assert.ok(exported);
    const attachmentStore = {
      saveAudioBufferSync(buffer, options = {}) {
        assert.ok(Buffer.isBuffer(buffer));
        assert.equal(options.sourceKind, 'assistant_tts');
        return {
          assetPath: 'C:/managed/imported-reply.wav',
          durationMs: options.durationMs,
          sourceKind: options.sourceKind,
        };
      },
    };

    const result = importSession(store, exported, attachmentStore);

    assert.ok(result);
    const importedSession = store.getSession(result.id);
    assert.equal(importedSession.messages[0].attachments[0].mimeType, 'audio/wav');
    assert.equal(importedSession.messages[0].attachments[0].sourceKind, 'assistant_tts');
    assert.equal(importedSession.messages[0].attachments[0].assetPath, 'C:/managed/imported-reply.wav');
  });

  it('throws a structured attachment error and cleans up restored assets on partial import failure', () => {
    const store = createMockSessionStore();
    const savedAssetPath = 'C:/managed/imported-first.png';
    const deletedAssetPaths = [];
    const payload = JSON.stringify({
      format: 'jenny-session-export',
      format_version: 1,
      session: {
        title: 'Partial Import',
        messages: [
          {
            id: 'msg_partial',
            role: 'user',
            content: 'two images',
            attachments: [
              {
                id: 'image_first',
                kind: 'image',
                displayName: 'first.png',
                _exportedData: Buffer.from('first-image').toString('base64'),
                _exportedMime: 'image/png',
              },
              {
                id: 'image_second',
                kind: 'image',
                displayName: 'second.png',
                _exportedData: Buffer.from('second-image').toString('base64'),
                _exportedMime: 'image/png',
              },
            ],
          },
        ],
      },
    });
    let saveCount = 0;
    const attachmentStore = {
      saveImageBufferSync() {
        saveCount += 1;
        if (saveCount === 1) {
          return { assetPath: savedAssetPath };
        }
        throw new Error('image write failed');
      },
      deleteAssets(assetPaths) {
        deletedAssetPaths.push(...assetPaths);
        return { deletedCount: assetPaths.length, deletedPaths: assetPaths };
      },
    };

    assertSessionImportError(() => importSession(store, payload, attachmentStore), {
      code: SESSION_IMPORT_ERROR_CODES.ATTACHMENT_FAILED,
      reason: 'attachment_failed',
    });
    assert.deepEqual(deletedAssetPaths, [savedAssetPath]);
    assert.deepEqual(store._sessions, {});
  });
});

describe('addressed session messages (role:context) in export and import', () => {
  const included = (n, extra = {}) => E.buildIncludedRow(F.makeEnvelope(n, { body: `from chat ${n}` }), { turn_id: 'turn_1', timestamp: F.iso(n), ...extra });
  const receipt = (n) => E.buildDiscardReceiptRow(F.makeEnvelope(n, { body: `discarded ${n}` }), { timestamp: F.iso(n) });
  const payloadOf = (messages, version = 2) => JSON.stringify({
    format: 'jenny-session-export', format_version: version, session: { title: 'Mail chat', messages },
  });

  it('exports the canonical rows with their envelope and imports them back as inert history', () => {
    const rows = [
      { id: 'u0', role: 'user', content: 'earlier' },
      included(1),
      receipt(2),
      { id: 'u1', role: 'user', content: 'prompt' },
    ];
    const source = createMockSessionStore({ sess_mail: { id: 'sess_mail', title: 'Mail chat', messages: rows } });
    const exported = JSON.parse(exportSession(source, 'sess_mail'));
    assert.equal(exported.format_version, 2, 'context rows need a reader that knows role context');
    const exportedRow = exported.session.messages.find((m) => m.id === `ctx_${F.uuid(1)}`);
    assert.equal(exportedRow.role, 'context');
    assert.equal(exportedRow.session_message.message_id, F.uuid(1));

    const target = createMockSessionStore();
    const result = importSession(target, JSON.stringify(exported));
    assert.equal(result.dropped_context_row_count, undefined);
    const imported = target.getSession(result.id);
    assert.deepEqual(imported.messages.map((m) => m.id), ['u0', `ctx_${F.uuid(1)}`, `ctxr_${F.uuid(2)}`, 'u1']);
    const context = imported.messages[1];
    assert.equal(context.role, 'context');
    assert.equal(context.kind, 'session_message');
    assert.equal(context.content, 'from chat 1');
    assert.equal(context.turn_id, 'turn_1');
    assert.deepEqual(context.session_message, rows[1].session_message);
    assert.equal(imported.messages[2].disposition, 'discarded');
    // Never mints delivery state: the imported session has an empty mailbox.
    assert.deepEqual(imported.session_mail.inbox, []);
    assert.deepEqual(imported.session_mail.outbox, []);
    assert.deepEqual(imported.session_mail.admission_snapshots, []);
  });

  it('JB-400: a plain import keeps a local model and leaves a cloud one for the owner to pick', () => {
    const kept = (model) => {
      const store = createMockSessionStore();
      const payload = JSON.parse(payloadOf([{ id: 'u0', role: 'user', content: 'plain' }], 1));
      payload.session.preferred_model = model;
      return store.getSession(importSession(store, JSON.stringify(payload)).id).preferred_model;
    };
    assert.deepEqual(['gemma4:e4b', 'gpt-6-astra', 'api-provider/a/b', 'team/x', 'gpt-oss:120b-cloud'].map(kept), ['gemma4:e4b', '', '', '', '']);
  });

  it('imports format 1 and 2, and still refuses a newer format', () => {
    const rows = [{ id: 'u0', role: 'user', content: 'plain' }];
    for (const version of [1, 2]) {
      const store = createMockSessionStore();
      assert.equal(importSession(store, payloadOf(rows, version)).title, 'Mail chat (imported)');
    }
    assertSessionImportError(() => importSession(createMockSessionStore(), payloadOf(rows, EXPORT_FORMAT_VERSION + 1)), {
      code: SESSION_IMPORT_ERROR_CODES.FORMAT_MISMATCH,
      reason: 'unsupported_format_version',
    });
  });

  it('drops and counts a context row that fails strict re-validation, never coercing it to another role', () => {
    const good = included(1);
    const wrongContent = { ...included(2), content: 'a different text' };
    const forgedSha = included(3);
    forgedSha.session_message = { ...forgedSha.session_message, body: 'tampered body' };
    const wrongId = { ...included(4), id: 'ctx_not-the-message-id' };
    const noEnvelope = { id: 'ctx_5', role: 'context', kind: 'session_message', content: 'orphan' };
    const unknownKind = { ...included(6), kind: 'handoff' };
    const extraEnvelopeKey = included(7);
    extraEnvelopeKey.session_message = { ...extraEnvelopeKey.session_message, authority: 'admin' };
    const store = createMockSessionStore();
    const result = importSession(store, payloadOf([
      { id: 'u0', role: 'user', content: 'keep me' }, good, wrongContent, forgedSha, wrongId, noEnvelope, unknownKind, extraEnvelopeKey,
    ]));
    assert.equal(result.dropped_context_row_count, 6);
    const messages = store.getSession(result.id).messages;
    assert.deepEqual(messages.map((m) => m.id), ['u0', `ctx_${F.uuid(1)}`]);
    assert.ok(messages.every((m) => m.role !== 'assistant'), 'no dropped row became assistant text');
  });

  it('strips unknown keys from an imported context row but keeps the validated fields', () => {
    const row = { ...included(1), tool_call: { call_id: 'x' }, attachments: [], injected_flag: true };
    const store = createMockSessionStore();
    const result = importSession(store, payloadOf([row]));
    assert.ok(result.stripped_message_keys.includes('injected_flag'));
    const [message] = store.getSession(result.id).messages;
    assert.equal(message.role, 'context');
    assert.equal(message.injected_flag, undefined);
    assert.ok(!message.tool_call, 'no tool metadata rides on a context row');
  });

  it('a format-1 payload carrying a forged context row is still strictly re-validated', () => {
    const store = createMockSessionStore();
    const result = importSession(store, payloadOf([{ id: 'x', role: 'context', content: 'hi' }], 1));
    assert.equal(result.dropped_context_row_count, 1);
    assert.deepEqual(store.getSession(result.id).messages, []);
  });
});

describe('video attachments in export (row 143 S3)', () => {
  it('keeps the video entry but never its local path, and packages no media for it', () => {
    const session = {
      id: 'sess_video', title: 'Clip', created_at: '2026-12-12T00:00:00Z', updated_at: '2026-12-12T01:00:00Z',
      messages: [{
        id: 'msg_user', role: 'user', content: 'What happens?',
        attachments: [{ id: 'video_1', kind: 'video', displayName: 'trip.mp4', stillCount: 8, assetPath: 'C:/Users/me/AppData/x/video/1_aaaaaaaaaaaa_s01.jpg' }],
      }],
    };
    const store = createMockSessionStore({ sess_video: session });
    const attachmentStore = { resolveSafePath() { throw new Error('video media is not read'); } };
    const exported = JSON.parse(exportSession(store, session.id, attachmentStore, { requireManagedMedia: true })).session;
    const [attachment] = exported.messages[0].attachments;
    assert.equal(attachment.kind, 'video');
    assert.equal(attachment.assetPath, undefined);
    assert.equal(attachment._exportedData, undefined);
  });
});

describe('helper sessions (row 257)', () => {
  const base = (id, extra = {}) => ({
    id, title: `Chat ${id}`, created_at: '2026-12-20T00:00:00Z', updated_at: '2026-12-20T01:00:00Z',
    messages: [{ id: 'msg_user', role: 'user', content: 'Hello' }], ...extra,
  });

  it('export refuses a helper id as it refuses a missing one, and still exports an ordinary chat', () => {
    const store = createMockSessionStore({ sess_chat: base('sess_chat'), sess_helper: base('sess_helper', { session_type: 'helper' }) });
    assert.equal(exportSession(store, 'sess_helper'), null);
    assert.equal(exportSession(store, 'sess_never'), null);
    assert.equal(JSON.parse(exportSession(store, 'sess_chat')).session.title, 'Chat sess_chat');
  });

  it('import never yields a helper, even from a file that claims the helper type', () => {
    const store = createMockSessionStore();
    const payload = JSON.stringify({
      format: 'jenny-session-export', format_version: 2,
      session: { id: 'sess_src', title: 'Claims', session_type: 'helper',
        helper_meta: { schema_version: 1, helper_id: 'h1', parent_session_id: 'p1', root_run_id: 'r1', depth: 1 },
        messages: [{ id: 'msg_user', role: 'user', content: 'Hello' }] },
    });
    const result = importSession(store, payload);
    assert.notEqual(store.getSession(result.id).session_type, 'helper');
    assert.equal(store.getSession(result.id).session_type, 'chat');
  });
});
