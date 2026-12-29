'use strict';

// new-test-file: row 272 project ticket store (server/team/tickets/ticket-store.js)

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { LIMITS, STORE_DIRS } = require('../../server/team/collab-contract');
const { CHECKPOINT_MS, createTicketStore } = require('../../server/team/tickets/ticket-store');
const { newTicket, setState, setField, addEntry, addComment, validateTicket } = require('../../server/team/tickets/ticket-schema');
const { validateDrafts } = require('../../server/team/tickets/ticket-proposals');
const { linkDirectory } = require('../helpers/platform-skips');

const P = 'project_alpha';
const NOW = Date.parse('2026-12-23T12:00:00.000Z');
const WHO = { by: 'member_a', at: new Date(NOW).toISOString() };

function fixture(t, { now = NOW } = {}) {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-ticket-store-')));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const folder = path.join(profile, STORE_DIRS.project_tickets, P);
  const lines = [];
  const clock = { now };
  const timers = { waiting: new Map(), next: 1,
    setTimeout(run, ms) { const id = timers.next; timers.next += 1; timers.waiting.set(id, { run, ms }); return id; },
    clearTimeout(id) { timers.waiting.delete(id); },
    fire(ms) { for (const [id, timer] of [...timers.waiting]) if (timer.ms === ms) { timers.waiting.delete(id); timer.run(); } } };
  const make = () => createTicketStore({ userDataPath: profile, logger: (...line) => lines.push(line), clock: () => clock.now, timers, validateDrafts });
  const files = () => (fs.existsSync(folder) ? fs.readdirSync(folder, { recursive: true }).map(String).map((name) => name.replaceAll('\\', '/')).sort() : []);
  return { profile, folder, lines, clock, timers, make, files };
}
const add = (project, title = 'Fix the login page') => {
  const made = project.add((number) => newTicket({ projectId: P, number, title, text: '' }, WHO));
  assert.equal(made.ok, true, JSON.stringify(made));
  return made.ticket;
};
async function opened(store) {
  const answer = await store.open(P);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return answer.project;
}

test('a create writes the counter and one ticket, a change writes one ticket, and a read writes nothing', async (t) => {
  const fx = fixture(t);
  const store = fx.make();
  const project = await opened(store);
  assert.deepEqual(fx.files(), [], 'opening an empty project makes no folder');
  const ticket = add(project);
  assert.deepEqual(fx.files(), ['counter.json', 't', 't/1.json']);
  add(project, 'Second');
  const stamp = (name) => fs.statSync(path.join(fx.folder, name), { bigint: true }).mtimeNs;
  const before = [stamp('counter.json'), stamp('t/2.json')];
  setState(ticket, 'doing', WHO);
  assert.deepEqual(project.put(ticket), { ok: true });
  assert.deepEqual([stamp('counter.json'), stamp('t/2.json')], before, 'no other file was written');
  assert.equal(project.row(1).state, 'doing');
  assert.equal(project.get(1).ticket.state, 'doing');
});

test('the checkpoint is written after a quiet time, removed before the next write, and a crash between loses nothing', async (t) => {
  const fx = fixture(t);
  const store = fx.make();
  const project = await opened(store);
  const ticket = add(project);
  assert.equal(fx.files().includes('index.json'), false);
  fx.timers.fire(CHECKPOINT_MS);
  assert.equal(fx.files().includes('index.json'), true);
  setField(ticket, 'title', 'Fix the login page on Safari', WHO);
  project.put(ticket);
  assert.equal(fx.files().includes('index.json'), false, 'a checkpoint that is no longer true is gone before the write');
  // A crash here: no flush. The next start reads the ticket files.
  const again = await opened(fx.make());
  assert.equal(again.row(1).title, 'Fix the login page on Safari');
  assert.equal(fx.lines.some(([, event]) => event === 'team_tickets.index_rebuilt'), true);
});

test('a checkpoint is used when it names the folder\'s tickets, and rebuilt when it does not or is broken', async (t) => {
  const fx = fixture(t);
  const store = fx.make();
  add(await opened(store));
  store.dispose();
  const rebuilds = () => fx.lines.filter(([, event]) => event === 'team_tickets.index_rebuilt').length;
  const from = rebuilds();
  await opened(fx.make());
  assert.equal(rebuilds(), from, 'a true checkpoint is enough');
  const index = path.join(fx.folder, 'index.json');
  const good = fs.readFileSync(index, 'utf8');
  for (const bad of ['{ broken', JSON.stringify({ ...JSON.parse(good), rows: [] }), good.replace('"project_id":"project_alpha"', '"project_id":"project_beta"')]) {
    fs.writeFileSync(index, bad);
    const before = rebuilds();
    const project = await opened(fx.make());
    assert.equal(project.row(1).title, 'Fix the login page');
    assert.equal(rebuilds(), before + 1);
  }
});

test('a number is never used twice: not after its ticket is gone and the rows are rebuilt, nor after a write that failed', async (t) => {
  const fx = fixture(t);
  const store = fx.make();
  const project = await opened(store);
  add(project);
  const second = add(project, 'Second');
  second.deleted = { by: 'member_a', at: WHO.at };
  project.put(second);
  store.dispose();
  fx.clock.now += LIMITS.TICKET_TRASH_MS + 1;
  const later = await opened(fx.make());
  assert.equal(later.row(2), null, 'swept after its seven days');
  assert.equal(fx.files().includes('t/2.json'), false);
  fs.rmSync(path.join(fx.folder, 'index.json'), { force: true });
  const rebuilt = await opened(fx.make());
  assert.equal(add(rebuilt, 'Third').number, 3);
  // The counter is gone too: the folder itself says what was used.
  fs.rmSync(path.join(fx.folder, 'counter.json'));
  assert.equal(add(await opened(fx.make()), 'Fourth').number, 4);
});

test('a refused ticket file is set aside once and its number stays used; the rest load; a newer schema is left alone', async (t) => {
  const fx = fixture(t);
  const project = await opened(fx.make());
  add(project); add(project, 'Second');
  fs.writeFileSync(path.join(fx.folder, 't', '2.json'), '{ broken');
  const again = await opened(fx.make());
  assert.deepEqual([...again.rows()].map((row) => row.number), [1]);
  assert.equal(fx.files().some((name) => /^t\/2\.refused-\d+\.json$/u.test(name)), true);
  assert.equal(add(again, 'Third').number, 3);
  const newer = path.join(fx.folder, 't', '1.json');
  const text = JSON.stringify({ ...JSON.parse(fs.readFileSync(newer, 'utf8')), schema_version: 2 });
  fs.writeFileSync(newer, text);
  const answer = await fx.make().open(P);
  assert.equal(answer.error.reason, 'team_tickets_unavailable');
  assert.equal(fs.readFileSync(newer, 'utf8'), text, 'byte for byte as it was');
});

test('a linked folder is never followed, and logs hold no title', async (t) => {
  const fx = fixture(t);
  const store = fx.make();
  add(await opened(store), 'Secret title');
  store.dispose();
  const outside = path.join(fx.profile, 'elsewhere');
  fs.renameSync(path.join(fx.folder, 't'), outside);
  linkDirectory(outside, path.join(fx.folder, 't'));
  assert.equal((await fx.make().open(P)).error.reason, 'team_tickets_unavailable');
  assert.equal(JSON.stringify(fx.lines).includes('Secret'), false);
});

test('removing a project deletes its folder and an open handle then refuses; prune keeps a project whose state is unknown', async (t) => {
  const fx = fixture(t);
  const store = fx.make();
  const project = await opened(store);
  const ticket = add(project);
  assert.equal(store.prune(() => { throw new Error('store closed'); }), 0);
  assert.equal(store.prune(() => true), 0);
  const late = store.open('project_beta');
  assert.equal(store.remove(P), true);
  assert.deepEqual(fx.files(), []);
  assert.equal(project.put(ticket).error.reason, 'team_tickets_unavailable');
  assert.equal(project.add(() => ticket).ok, false);
  assert.deepEqual(fx.files(), [], 'a late write does not bring the folder back');
  assert.equal(store.remove('project_beta'), true);
  assert.equal((await late).error?.reason, 'team_tickets_unavailable', 'a load that began before a removal is not held');
  add(await opened(store));
  assert.equal(store.prune(() => false), 1);
});

test('the oldest changes go past the cap, never a comment or the creation, and the file stays valid', () => {
  const ticket = newTicket({ projectId: P, number: 1, title: 'A', text: '' }, WHO);
  addComment(ticket, 'Kept', WHO);
  for (let n = 0; n < LIMITS.TICKET_CHANGES_MAX + 20; n += 1) addEntry(ticket, WHO, 'title');
  assert.equal(ticket.activity.filter((entry) => entry.kind !== 'comment').length, LIMITS.TICKET_CHANGES_MAX);
  assert.deepEqual(ticket.activity.slice(0, 2).map((entry) => entry.kind), ['created', 'comment']);
  assert.equal(validateTicket(ticket, P, 1).ok, true);
  for (const bad of [{ extra: 1 }, { state: 'nope' }, { due: '2026-02-30' }, { label: ' x ' }, { closed_at: WHO.at }, { last_seq: 1 }]) {
    assert.equal(validateTicket({ ...ticket, ...bad }, P, 1).ok, false, JSON.stringify(bad));
  }
  assert.equal(validateTicket(ticket, 'project_beta', 1).ok, false);
  assert.equal(validateTicket(ticket, P, 2).ok, false);
});

test('JB-730: storage preset bounds project, team, member share and disk reserve; shrinking writes still fit', async (t) => {
  const fx = fixture(t);
  let freeBytes = 1e12;
  const openWith = (limits) => createTicketStore({
    userDataPath: fx.profile, logger: (...line) => fx.lines.push(line), clock: () => fx.clock.now,
    timers: fx.timers, validateDrafts, limits, statfs: () => ({ bavail: freeBytes, bsize: 1 }),
  });
  // Per-member share: member_reader commenting on member_a's ticket hits their own share, not member_a's.
  const store = openWith({ projectBytes: 20_000, teamBytes: 20_000, memberBytes: 3500 });
  const alpha = (await store.open(P)).project;
  const t1 = alpha.add((n) => newTicket({ projectId: P, number: n, title: 'T1', text: 'base' }, WHO), undefined, { by: 'member_a' }).ticket;
  const readerWho = { by: 'member_reader', at: WHO.at };
  const big = 'c'.repeat(2500);
  addComment(t1, big, readerWho);
  assert.equal(alpha.put(t1, { by: 'member_reader' }).ok, true);
  addComment(t1, big, readerWho);
  assert.equal(alpha.put(t1, { by: 'member_reader' }).error?.reason, 'team_ticket_limit', 'reader exceeds own share');
  // Another member can still add a comment to the same ticket (re-read clean ticket first).
  const fresh = alpha.get(1).ticket;
  addComment(fresh, 'small note', { by: 'member_b', at: WHO.at });
  assert.equal(alpha.put(fresh, { by: 'member_b' }).ok, true, 'other member still has their own share');
  // Deleting a comment shrinks the ticket and frees the reader's share.
  const shrunk = alpha.get(1).ticket;
  const own = shrunk.activity.find((entry) => entry.kind === 'comment' && entry.by === 'member_reader');
  own.text = '';
  own.gone = true;
  assert.equal(alpha.put(shrunk, { by: 'member_reader' }).ok, true, 'shrinking write succeeds');
  addComment(shrunk, big, readerWho);
  assert.equal(alpha.put(shrunk, { by: 'member_reader' }).ok, true, 'freed share accepts a new comment');
  // Checkpoint persists usage across restarts; team total counts cold projects on disk.
  store.dispose();
  const restarted = openWith({ projectBytes: 20_000, teamBytes: 4000, memberBytes: 20_000 });
  const beta = (await restarted.open('project_beta')).project;
  const overTeam = beta.add((n) => newTicket({ projectId: 'project_beta', number: n, title: 'T2', text: 'x'.repeat(2000) }, { by: 'member_b', at: WHO.at }), undefined, { by: 'member_b' });
  assert.equal(overTeam.error?.reason, 'team_ticket_limit', 'team cap includes cold project alpha on disk');
  // Disk pressure refuses growing writes with disk_pressure while allowing shrinking ones.
  freeBytes = 0;
  const alphaAgain = (await restarted.open(P)).project;
  const grown = alphaAgain.get(1).ticket;
  addComment(grown, 'new text', { by: 'member_b', at: WHO.at });
  assert.equal(alphaAgain.put(grown, { by: 'member_b' }).error?.reason, 'disk_pressure');
  restarted.dispose();
});
