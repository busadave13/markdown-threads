import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { SidecarManager } from '../../sidecarManager';
import type { SidecarFile, CommentThread } from '../../models/types';

/**
 * Helper: create a fresh SidecarManager instance for test isolation.
 * (The singleton export is for production; tests use their own instance.)
 */
function makeSidecar(): SidecarManager {
  return new SidecarManager();
}

/** Helper: build a minimal valid SidecarFile */
function emptySidecar(doc = 'test.md'): SidecarFile {
  return { doc, version: '2.0', comments: [] };
}

/** Helper: build a text-selection anchor */
function makeAnchor(selectedText = 'important text', startOffset = 50, endOffset = 64) {
  return {
    selectedText,
    textContext: { prefix: 'some prefix context here...', suffix: 'some suffix context here...' },
    markdownRange: { startOffset, endOffset },
  };
}

/** Helper: build a thread stub (Omit<CommentThread, 'id'>) */
function threadStub(overrides: Partial<Omit<CommentThread, 'id'>> = {}): Omit<CommentThread, 'id'> {
  return {
    anchor: makeAnchor(),
    status: 'open',
    anchorStatus: 'current',
    thread: [
      {
        id: 'entry-1',
        author: 'alice',
        body: 'Looks good!',
        created: new Date().toISOString(),
        edited: null,
      },
    ],
    ...overrides,
  };
}

suite('SidecarManager Test Suite', () => {
  // ── Path helpers ──────────────────────────────────────────────────

  test('getSidecarPath returns .comments.json sibling', () => {
    const mgr = makeSidecar();
    const result = mgr.getSidecarPath('/repo/design/doc.md');
    assert.strictEqual(result, path.join('/repo/design', 'doc.comments.json'));
  });

  test('getSidecarPath strips only .md extension', () => {
    const mgr = makeSidecar();
    const result = mgr.getSidecarPath('/repo/notes.md');
    assert.strictEqual(result, path.join('/repo', 'notes.comments.json'));
  });

  test('getSidecarPath handles nested directories', () => {
    const mgr = makeSidecar();
    const result = mgr.getSidecarPath('/a/b/c/deep.md');
    assert.strictEqual(result, path.join('/a/b/c', 'deep.comments.json'));
  });

  // ── createEmptySidecar ────────────────────────────────────────────

  test('createEmptySidecar returns valid structure', () => {
    const mgr = makeSidecar();
    const sc = mgr.createEmptySidecar('design.md');
    assert.strictEqual(sc.doc, 'design.md');
    assert.strictEqual(sc.version, '2.0');
    assert.ok(Array.isArray(sc.comments));
    assert.strictEqual(sc.comments.length, 0);
  });

  // ── addThread ────────────────────────────────────────────────────

  test('addThread assigns a UUID and appends to comments', () => {
    const mgr = makeSidecar();
    const sc = emptySidecar();
    const added = mgr.addThread(sc, threadStub());

    assert.strictEqual(sc.comments.length, 1);
    assert.ok(added.id, 'thread must receive an id');
    assert.strictEqual(added.anchor.selectedText, 'important text');
    assert.strictEqual(added.status, 'open');
    assert.strictEqual(added.anchorStatus, 'current');
    assert.strictEqual(added.thread.length, 1);
  });

  test('addThread generates unique IDs for multiple threads', () => {
    const mgr = makeSidecar();
    const sc = emptySidecar();
    const t1 = mgr.addThread(sc, threadStub());
    const t2 = mgr.addThread(sc, threadStub({ anchor: makeAnchor('api endpoint', 100, 112) }));

    assert.strictEqual(sc.comments.length, 2);
    assert.notStrictEqual(t1.id, t2.id);
  });

  // ── addReply ─────────────────────────────────────────────────────

  test('addReply appends an entry with a new UUID', () => {
    const mgr = makeSidecar();
    const sc = emptySidecar();
    const thread = mgr.addThread(sc, threadStub());

    const reply = mgr.addReply(sc, thread.id, {
      author: 'bob',
      body: 'I agree.',
      created: new Date().toISOString(),
      edited: null,
    });

    assert.ok(reply);
    assert.ok(reply!.id);
    assert.strictEqual(reply!.author, 'bob');
    assert.strictEqual(thread.thread.length, 2); // original + reply
  });

  test('addReply returns null for unknown threadId', () => {
    const mgr = makeSidecar();
    const sc = emptySidecar();

    const reply = mgr.addReply(sc, 'nonexistent-id', {
      author: 'bob',
      body: 'Hi',
      created: new Date().toISOString(),
      edited: null,
    });

    assert.strictEqual(reply, null);
  });

  test('addReply rejects replies to resolved threads', () => {
    const mgr = makeSidecar();
    const sc = emptySidecar();
    const thread = mgr.addThread(sc, threadStub({ status: 'resolved' }));

    const reply = mgr.addReply(sc, thread.id, {
      author: 'bob',
      body: 'This should require reopening first.',
      created: new Date().toISOString(),
      edited: null,
    });

    assert.strictEqual(reply, null);
    assert.strictEqual(thread.thread.length, 1);
  });

  // ── resolve / reopen ─────────────────────────────────────────────

  test('resolveThread records resolver and timestamp without changing anchor health', () => {
    const mgr = makeSidecar();
    const sc = emptySidecar();
    const thread = mgr.addThread(sc, threadStub({ anchorStatus: 'stale' }));
    const resolvedAt = '2026-07-28T15:00:00.000Z';

    const resolved = mgr.resolveThread(sc, thread.id, 'bob', resolvedAt);

    assert.strictEqual(resolved, thread);
    assert.strictEqual(thread.status, 'resolved');
    assert.strictEqual(thread.anchorStatus, 'stale');
    assert.strictEqual(thread.resolvedBy, 'bob');
    assert.strictEqual(thread.resolvedAt, resolvedAt);
  });

  test('resolveThread is idempotent and preserves original resolution metadata', () => {
    const mgr = makeSidecar();
    const sc = emptySidecar();
    const thread = mgr.addThread(sc, threadStub());

    mgr.resolveThread(sc, thread.id, 'alice', '2026-07-28T15:00:00.000Z');
    mgr.resolveThread(sc, thread.id, 'bob', '2026-07-28T16:00:00.000Z');

    assert.strictEqual(thread.resolvedBy, 'alice');
    assert.strictEqual(thread.resolvedAt, '2026-07-28T15:00:00.000Z');
  });

  test('resolveThread returns null for unknown thread', () => {
    const mgr = makeSidecar();
    assert.strictEqual(
      mgr.resolveThread(emptySidecar(), 'missing', 'alice'),
      null,
    );
  });

  test('reopenThread clears resolution metadata and preserves anchor health', () => {
    const mgr = makeSidecar();
    const sc = emptySidecar();
    const thread = mgr.addThread(sc, threadStub({ anchorStatus: 'stale' }));
    mgr.resolveThread(sc, thread.id, 'alice', '2026-07-28T15:00:00.000Z');

    const reopened = mgr.reopenThread(sc, thread.id);

    assert.strictEqual(reopened, thread);
    assert.strictEqual(thread.status, 'open');
    assert.strictEqual(thread.anchorStatus, 'stale');
    assert.strictEqual(thread.resolvedBy, undefined);
    assert.strictEqual(thread.resolvedAt, undefined);
  });

  test('reopenThread returns null for unknown thread', () => {
    const mgr = makeSidecar();
    assert.strictEqual(mgr.reopenThread(emptySidecar(), 'missing'), null);
  });

  // ── deleteThread ─────────────────────────────────────────────────

  test('deleteThread removes the thread', () => {
    const mgr = makeSidecar();
    const sc = emptySidecar();
    const thread = mgr.addThread(sc, threadStub());

    const deleted = mgr.deleteThread(sc, thread.id);
    assert.strictEqual(deleted, true);
    assert.strictEqual(sc.comments.length, 0);
  });

  test('deleteThread returns false for unknown id', () => {
    const mgr = makeSidecar();
    const sc = emptySidecar();

    assert.strictEqual(mgr.deleteThread(sc, 'no-such-id'), false);
  });

  // ── deleteComment (by index) ─────────────────────────────────────

  test('deleteComment removes a comment by index', () => {
    const mgr = makeSidecar();
    const sc = emptySidecar();
    const thread = mgr.addThread(sc, threadStub());

    // Add a second comment so deletion doesn't remove thread
    mgr.addReply(sc, thread.id, {
      author: 'bob',
      body: 'Reply',
      created: new Date().toISOString(),
      edited: null,
    });

    assert.strictEqual(thread.thread.length, 2);
    const deleted = mgr.deleteComment(sc, thread.id, 0);
    assert.strictEqual(deleted, true);
    assert.strictEqual(thread.thread.length, 1);
    assert.strictEqual(thread.thread[0].author, 'bob');
  });

  test('deleteComment removes entire thread when last comment is deleted', () => {
    const mgr = makeSidecar();
    const sc = emptySidecar();
    const thread = mgr.addThread(sc, threadStub());

    assert.strictEqual(sc.comments.length, 1);
    const deleted = mgr.deleteComment(sc, thread.id, 0);
    assert.strictEqual(deleted, true);
    assert.strictEqual(sc.comments.length, 0);
  });

  test('deleteComment returns false for out-of-range index', () => {
    const mgr = makeSidecar();
    const sc = emptySidecar();
    const thread = mgr.addThread(sc, threadStub());

    assert.strictEqual(mgr.deleteComment(sc, thread.id, -1), false);
    assert.strictEqual(mgr.deleteComment(sc, thread.id, 99), false);
  });

  test('deleteComment returns false for unknown thread', () => {
    const mgr = makeSidecar();
    const sc = emptySidecar();

    assert.strictEqual(mgr.deleteComment(sc, 'no-such-id', 0), false);
  });

  // ── deleteCommentById ────────────────────────────────────────────

  test('deleteCommentById removes the correct entry', () => {
    const mgr = makeSidecar();
    const sc = emptySidecar();
    const thread = mgr.addThread(sc, threadStub());

    const reply = mgr.addReply(sc, thread.id, {
      author: 'bob',
      body: 'Reply',
      created: new Date().toISOString(),
      edited: null,
    });

    assert.strictEqual(thread.thread.length, 2);
    const deleted = mgr.deleteCommentById(sc, thread.id, reply!.id);
    assert.strictEqual(deleted, true);
    assert.strictEqual(thread.thread.length, 1);
    assert.strictEqual(thread.thread[0].id, 'entry-1'); // original remains
  });

  test('deleteCommentById returns false for unknown comment id', () => {
    const mgr = makeSidecar();
    const sc = emptySidecar();
    const thread = mgr.addThread(sc, threadStub());

    assert.strictEqual(mgr.deleteCommentById(sc, thread.id, 'no-such-comment'), false);
  });

  test('deleteCommentById returns false for unknown thread id', () => {
    const mgr = makeSidecar();
    const sc = emptySidecar();

    assert.strictEqual(mgr.deleteCommentById(sc, 'no-such-thread', 'any'), false);
  });

  // ── editComment ──────────────────────────────────────────────────

  test('editComment updates body and sets edited timestamp', () => {
    const mgr = makeSidecar();
    const sc = emptySidecar();
    const thread = mgr.addThread(sc, threadStub());

    const original = thread.thread[0];
    assert.strictEqual(original.edited, null);

    const updated = mgr.editComment(sc, thread.id, original.id, 'Updated body');
    assert.ok(updated);
    assert.strictEqual(updated!.body, 'Updated body');
    assert.ok(updated!.edited, 'edited should be set');
  });

  test('editComment returns null for unknown thread', () => {
    const mgr = makeSidecar();
    const sc = emptySidecar();

    assert.strictEqual(mgr.editComment(sc, 'no-thread', 'no-comment', 'x'), null);
  });

  test('editComment returns null for unknown comment', () => {
    const mgr = makeSidecar();
    const sc = emptySidecar();
    const thread = mgr.addThread(sc, threadStub());

    assert.strictEqual(mgr.editComment(sc, thread.id, 'no-comment', 'x'), null);
  });

  // ── File I/O round-trip ──────────────────────────────────────────

  test('writeSidecar and readSidecar round-trip correctly', async () => {
    const mgr = makeSidecar();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-test-'));
    const docPath = path.join(tmpDir, 'design.md');

    // Create a dummy md file so paths resolve
    fs.writeFileSync(docPath, '# Test', 'utf-8');

    const sc = emptySidecar('design.md');
    mgr.addThread(sc, threadStub());

    await mgr.writeSidecar(docPath, sc);

    const loaded = await mgr.readSidecar(docPath);
    assert.ok(loaded);
    assert.strictEqual(loaded!.doc, 'design.md');
    assert.strictEqual(loaded!.version, '2.0');
    assert.strictEqual(loaded!.comments.length, 1);
    assert.strictEqual(loaded!.comments[0].anchor.selectedText, 'important text');
    assert.strictEqual(loaded!.comments[0].anchorStatus, 'current');

    // Cleanup
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('readSidecar migrates legacy stale lifecycle into independent anchor health', async () => {
    const mgr = makeSidecar();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-test-'));
    const docPath = path.join(tmpDir, 'legacy.md');
    const sidecarPath = mgr.getSidecarPath(docPath);
    const legacyThread = {
      ...threadStub(),
      id: 'legacy-thread',
      status: 'stale',
    };
    delete (legacyThread as { anchorStatus?: string }).anchorStatus;
    fs.writeFileSync(sidecarPath, JSON.stringify({
      doc: 'legacy.md',
      version: '2.0',
      comments: [legacyThread],
    }), 'utf-8');

    const loaded = await mgr.readSidecar(docPath);

    assert.ok(loaded);
    assert.strictEqual(loaded!.comments[0].status, 'open');
    assert.strictEqual(loaded!.comments[0].anchorStatus, 'stale');
    assert.strictEqual(
      JSON.parse(fs.readFileSync(sidecarPath, 'utf-8')).comments[0].status,
      'stale',
      'migration should not rewrite a sidecar merely by reading it',
    );

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('readSidecar defaults missing anchorStatus to current', async () => {
    const mgr = makeSidecar();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-test-'));
    const docPath = path.join(tmpDir, 'legacy-open.md');
    const sidecarPath = mgr.getSidecarPath(docPath);
    const legacyThread = {
      ...threadStub(),
      id: 'legacy-open-thread',
    };
    delete (legacyThread as { anchorStatus?: string }).anchorStatus;
    fs.writeFileSync(sidecarPath, JSON.stringify({
      doc: 'legacy-open.md',
      version: '2.0',
      comments: [legacyThread],
    }), 'utf-8');

    const loaded = await mgr.readSidecar(docPath);

    assert.ok(loaded);
    assert.strictEqual(loaded!.comments[0].status, 'open');
    assert.strictEqual(loaded!.comments[0].anchorStatus, 'current');

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('resolved thread metadata survives a file round-trip', async () => {
    const mgr = makeSidecar();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-test-'));
    const docPath = path.join(tmpDir, 'resolved.md');
    const sc = emptySidecar('resolved.md');
    const thread = mgr.addThread(sc, threadStub());
    mgr.resolveThread(sc, thread.id, 'alice', '2026-07-28T15:00:00.000Z');

    await mgr.writeSidecar(docPath, sc);
    const loaded = await mgr.readSidecar(docPath);

    assert.ok(loaded);
    assert.strictEqual(loaded!.comments[0].status, 'resolved');
    assert.strictEqual(loaded!.comments[0].resolvedBy, 'alice');
    assert.strictEqual(loaded!.comments[0].resolvedAt, '2026-07-28T15:00:00.000Z');

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('readSidecar returns null when file does not exist', async () => {
    const mgr = makeSidecar();
    const result = await mgr.readSidecar('/nonexistent/path/doc.md');
    assert.strictEqual(result, null);
  });

  test('readSidecar returns null for malformed JSON', async () => {
    const mgr = makeSidecar();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-test-'));
    const docPath = path.join(tmpDir, 'doc.md');
    const sidecarPath = mgr.getSidecarPath(docPath);

    fs.writeFileSync(sidecarPath, '{ this is not valid json }', 'utf-8');

    const result = await mgr.readSidecar(docPath);
    assert.strictEqual(result, null);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('readSidecar returns null for invalid schema (missing doc)', async () => {
    const mgr = makeSidecar();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-test-'));
    const docPath = path.join(tmpDir, 'doc.md');
    const sidecarPath = mgr.getSidecarPath(docPath);

    fs.writeFileSync(sidecarPath, JSON.stringify({ version: '1.0', comments: [] }), 'utf-8');

    const result = await mgr.readSidecar(docPath);
    assert.strictEqual(result, null);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('readSidecar returns null for wrong version', async () => {
    const mgr = makeSidecar();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-test-'));
    const docPath = path.join(tmpDir, 'doc.md');
    const sidecarPath = mgr.getSidecarPath(docPath);

    fs.writeFileSync(sidecarPath, JSON.stringify({ doc: 'doc.md', version: '3.0', comments: [] }), 'utf-8');

    const result = await mgr.readSidecar(docPath);
    assert.strictEqual(result, null);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('readSidecar returns null when comments is not an array', async () => {
    const mgr = makeSidecar();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-test-'));
    const docPath = path.join(tmpDir, 'doc.md');
    const sidecarPath = mgr.getSidecarPath(docPath);

    fs.writeFileSync(sidecarPath, JSON.stringify({ doc: 'doc.md', version: '1.0', comments: 'not-array' }), 'utf-8');

    const result = await mgr.readSidecar(docPath);
    assert.strictEqual(result, null);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('sidecarExists returns correct boolean', async () => {
    const mgr = makeSidecar();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-test-'));
    const docPath = path.join(tmpDir, 'design.md');

    assert.strictEqual(mgr.sidecarExists(docPath), false);

    // Write a sidecar with at least one thread (empty comments auto-deletes)
    const sc = emptySidecar('design.md');
    mgr.addThread(sc, threadStub());
    await mgr.writeSidecar(docPath, sc);

    assert.strictEqual(mgr.sidecarExists(docPath), true);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // ── onDidChange event ────────────────────────────────────────────

  test('writeSidecar fires onDidChange with correct origin', async () => {
    const mgr = makeSidecar();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-test-'));
    const docPath = path.join(tmpDir, 'design.md');
    const sc = emptySidecar('design.md');

    let firedDocPath: string | null = null;
    let firedOrigin: string | null = null;
    mgr.onDidChange((e) => {
      firedDocPath = e.docPath;
      firedOrigin = e.origin;
    });

    await mgr.writeSidecar(docPath, sc, 'editor');

    assert.ok(firedDocPath, 'onDidChange should have fired');
    assert.strictEqual(firedDocPath, docPath);
    assert.strictEqual(firedOrigin, 'editor');

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('writeSidecar defaults origin to internal', async () => {
    const mgr = makeSidecar();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-test-'));
    const docPath = path.join(tmpDir, 'design.md');
    const sc = emptySidecar('design.md');

    let firedOrigin: string | null = null;
    mgr.onDidChange((e) => {
      firedOrigin = e.origin;
    });

    await mgr.writeSidecar(docPath, sc);

    assert.strictEqual(firedOrigin, 'internal');

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // ── Editor→Sidecar→Preview sync contract ────────────────────────

  test('addThread returns thread with sidecar-assigned ID usable for addReply', () => {
    const mgr = makeSidecar();
    const sc = emptySidecar();
    const created = mgr.addThread(sc, threadStub());

    // The ID returned by addThread must be the same one stored in comments
    assert.strictEqual(sc.comments[0].id, created.id);

    // addReply using the RETURNED id must succeed
    const reply = mgr.addReply(sc, created.id, {
      author: 'bob',
      body: 'Reply using returned ID',
      created: new Date().toISOString(),
      edited: null,
    });

    assert.ok(reply, 'addReply should succeed when using the id from addThread');
    assert.strictEqual(sc.comments[0].thread.length, 2);
  });

  test('addReply fails when using a different UUID than addThread returned', () => {
    const mgr = makeSidecar();
    const sc = emptySidecar();
    mgr.addThread(sc, threadStub());

    // Using a locally-generated UUID (simulates old bug) should fail
    const wrongId = 'locally-generated-uuid-not-from-sidecar';
    const reply = mgr.addReply(sc, wrongId, {
      author: 'bob',
      body: 'This should not work',
      created: new Date().toISOString(),
      edited: null,
    });

    assert.strictEqual(reply, null, 'addReply must return null for mismatched ID');
  });

  test('editor-origin write fires onDidChange so preview listener runs', async () => {
    const mgr = makeSidecar();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-test-'));
    const docPath = path.join(tmpDir, 'sync.md');
    const sc = emptySidecar('sync.md');
    mgr.addThread(sc, threadStub());

    // Simulate preview listener: collect only non-preview events
    const editorEvents: string[] = [];
    mgr.onDidChange((e) => {
      if (e.origin !== 'preview') {
        editorEvents.push(e.origin);
      }
    });

    await mgr.writeSidecar(docPath, sc, 'editor');

    assert.strictEqual(editorEvents.length, 1);
    assert.strictEqual(editorEvents[0], 'editor');

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('preview-origin write fires onDidChange so editor listener runs', async () => {
    const mgr = makeSidecar();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-test-'));
    const docPath = path.join(tmpDir, 'sync.md');
    const sc = emptySidecar('sync.md');
    mgr.addThread(sc, threadStub());

    // Simulate editor listener: collect only non-editor events
    const previewEvents: string[] = [];
    mgr.onDidChange((e) => {
      if (e.origin !== 'editor') {
        previewEvents.push(e.origin);
      }
    });

    await mgr.writeSidecar(docPath, sc, 'preview');

    assert.strictEqual(previewEvents.length, 1);
    assert.strictEqual(previewEvents[0], 'preview');

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // ── deleteSidecar ──────────────────────────────────────────────────

  test('deleteSidecar removes existing sidecar file', async () => {
    const mgr = makeSidecar();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-test-'));
    const docPath = path.join(tmpDir, 'doc.md');

    // Write a sidecar so it exists
    const sc = emptySidecar('doc.md');
    mgr.addThread(sc, threadStub());
    await mgr.writeSidecar(docPath, sc);
    assert.strictEqual(mgr.sidecarExists(docPath), true);

    await mgr.deleteSidecar(docPath);
    assert.strictEqual(mgr.sidecarExists(docPath), false);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('deleteSidecar is a no-op when file does not exist', async () => {
    const mgr = makeSidecar();
    // Should not throw
    await mgr.deleteSidecar(path.join(os.tmpdir(), 'nonexistent-doc.md'));
  });

  // ── writeSidecar auto-delete on empty comments ──────────────────────

  test('writeSidecar deletes sidecar file when comments array is empty', async () => {
    const mgr = makeSidecar();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-test-'));
    const docPath = path.join(tmpDir, 'doc.md');

    // Create a sidecar with a thread
    const sc = emptySidecar('doc.md');
    mgr.addThread(sc, threadStub());
    await mgr.writeSidecar(docPath, sc);
    assert.strictEqual(mgr.sidecarExists(docPath), true);

    // Remove all threads and write — should delete the file
    sc.comments = [];
    await mgr.writeSidecar(docPath, sc, 'preview');
    assert.strictEqual(mgr.sidecarExists(docPath), false);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('writeSidecar fires onDidChange when deleting empty sidecar', async () => {
    const mgr = makeSidecar();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-test-'));
    const docPath = path.join(tmpDir, 'doc.md');

    // Create a sidecar with a thread
    const sc = emptySidecar('doc.md');
    mgr.addThread(sc, threadStub());
    await mgr.writeSidecar(docPath, sc);

    // Listen for change event
    let firedOrigin: string | null = null;
    let firedDocPath: string | null = null;
    mgr.onDidChange((e) => {
      firedOrigin = e.origin;
      firedDocPath = e.docPath;
    });

    // Remove all threads and write
    sc.comments = [];
    await mgr.writeSidecar(docPath, sc, 'preview');

    assert.strictEqual(firedOrigin, 'preview');
    assert.strictEqual(firedDocPath, docPath);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('deleteThread + writeSidecar deletes file when last thread removed', async () => {
    const mgr = makeSidecar();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-test-'));
    const docPath = path.join(tmpDir, 'doc.md');

    const sc = emptySidecar('doc.md');
    const thread = mgr.addThread(sc, threadStub());
    await mgr.writeSidecar(docPath, sc);
    assert.strictEqual(mgr.sidecarExists(docPath), true);

    // Delete the only thread, then write
    mgr.deleteThread(sc, thread.id);
    await mgr.writeSidecar(docPath, sc, 'preview');
    assert.strictEqual(mgr.sidecarExists(docPath), false);

    // readSidecar should return null
    const result = await mgr.readSidecar(docPath);
    assert.strictEqual(result, null);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('full round-trip: add thread, write, read, reply, write, read', async () => {
    const mgr = makeSidecar();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-test-'));
    const docPath = path.join(tmpDir, 'roundtrip.md');
    fs.writeFileSync(docPath, '# Test', 'utf-8');

    // Step 1: Create thread and write (simulates editor creating a comment)
    const sc1 = emptySidecar('roundtrip.md');
    const created = mgr.addThread(sc1, threadStub());
    await mgr.writeSidecar(docPath, sc1, 'editor');

    // Step 2: Read back (simulates preview refreshing)
    const sc2 = await mgr.readSidecar(docPath);
    assert.ok(sc2);
    assert.strictEqual(sc2!.comments.length, 1);
    assert.strictEqual(sc2!.comments[0].id, created.id);

    // Step 3: Reply using the id from the file (simulates preview replying)
    const reply = mgr.addReply(sc2!, created.id, {
      author: 'charlie',
      body: 'Reply from preview',
      created: new Date().toISOString(),
      edited: null,
    });
    assert.ok(reply);
    await mgr.writeSidecar(docPath, sc2!, 'preview');

    // Step 4: Read back again (simulates editor reloading)
    const sc3 = await mgr.readSidecar(docPath);
    assert.ok(sc3);
    assert.strictEqual(sc3!.comments[0].thread.length, 2);
    assert.strictEqual(sc3!.comments[0].thread[1].body, 'Reply from preview');

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
