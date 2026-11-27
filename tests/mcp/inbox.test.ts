import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { beforeEach, expect, test } from 'vitest';
import { readStatus } from '../../src/host/status';
import { Inbox } from '../../src/mcp/inbox';
import { findProject } from '../../src/mcp/project';
import { McpServer } from '../../src/mcp/server';
import { initRepo, tempDir } from '../host/helpers';

const base = tempDir('notes-mcp-');
const repo = initRepo(base, 'repo');
const legacyDir = join(repo, '.scratch/uwagi-ui');
const id = '2026-11-05-1200-abc123';

function writeBundle(bundleId: string, payload: object = { uwagi: [{ numer: 1 }, { numer: 2 }] }): string {
  const dir = join(legacyDir, bundleId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'uwagi.json'), JSON.stringify(payload));
  writeFileSync(join(dir, 'uwagi.md'), `# Notes ${bundleId}\n`);
  return dir;
}

const markDone = { bundle: id, number: 1, state: 'done', comment: 'Fixed contrast.' };

beforeEach(() => {
  rmSync(join(repo, '.scratch'), { recursive: true, force: true });
  rmSync(join(repo, '.herestt'), { recursive: true, force: true });
});

test('older bundle whose notes only carry typ reads unchanged', async () => {
  writeBundle(id, { schemat: 2, uwagi: [{ numer: 1, typ: 'spacing' }] });
  const inbox = new Inbox(repo);
  expect((await inbox.list()).bundles[0]).toMatchObject({ open: [1] });
  await inbox.setStatus(markDone);
  expect((await inbox.list()).bundles).toEqual([]);
});

test('missing notes directory yields an empty list, not an error', async () => {
  expect(await new Inbox(repo).list()).toMatchObject({ bundles: [], olderSkipped: 0, unreadable: [] });
});

test('bundle only in .scratch/uwagi-ui appears in list and can be read', async () => {
  writeBundle(id);
  expect(existsSync(join(repo, '.herestt'))).toBe(false);
  const inbox = new Inbox(repo);
  expect((await inbox.list()).bundles.map(b => b.id)).toEqual([id]);
  expect(await inbox.read(id)).toContain(`# Notes ${id}`);
});

test('same id in both directories: list deduplicates to one entry and read prefers .herestt', async () => {
  const oldDir = writeBundle(id);
  writeFileSync(join(oldDir, 'uwagi.md'), '# OLD\n');
  const newDir = join(repo, '.herestt', id);
  mkdirSync(newDir, { recursive: true });
  writeFileSync(join(newDir, 'uwagi.json'), JSON.stringify({ uwagi: [{ numer: 1 }] }));
  writeFileSync(join(newDir, 'uwagi.md'), '# NEW\n');
  const inbox = new Inbox(repo);
  const listed = await inbox.list();
  expect(listed.bundles).toHaveLength(1);
  expect(listed.bundles[0]).toMatchObject({ id, directory: newDir });
  expect(await inbox.read(id)).toBe('# NEW\n');
});

test('ids present at startup in either legacy or current directory are not treated as new by wait', async () => {
  writeBundle(id);
  const newId = '2026-11-05-1500-nowy22';
  const dir = join(repo, '.herestt', newId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'uwagi.json'), JSON.stringify({ uwagi: [{ numer: 1 }] }));
  writeFileSync(join(dir, 'uwagi.md'), '# n\n');
  const inbox = new Inbox(repo);
  await inbox.rememberExisting();
  expect(await inbox.wait(40, undefined, 5)).toMatchObject({ bundles: [], timedOut: true });
});

test('findProject stops at .git, .herestt, or legacy notes directory', () => {
  const root = join(base, 'find-project');
  const legacyOnly = join(root, 'legacy-only', 'sub');
  mkdirSync(join(root, 'legacy-only', '.scratch', 'uwagi-ui'), { recursive: true });
  mkdirSync(legacyOnly, { recursive: true });
  expect(findProject(legacyOnly)).toBe(resolve(join(root, 'legacy-only')));

  const currentOnly = join(root, 'current-only', 'sub');
  mkdirSync(join(root, 'current-only', '.herestt'), { recursive: true });
  mkdirSync(currentOnly, { recursive: true });
  expect(findProject(currentOnly)).toBe(resolve(join(root, 'current-only')));

  const gitRepo = join(root, 'git-repo', 'sub');
  mkdirSync(join(root, 'git-repo', '.git'), { recursive: true });
  mkdirSync(gitRepo, { recursive: true });
  expect(findProject(gitRepo)).toBe(resolve(join(root, 'git-repo')));
});

test('list: newest first, open numbers, closed bundle disappears, foreign names skipped', async () => {
  writeBundle(id);
  writeBundle('2026-11-05-1300-zzz999');
  mkdirSync(join(legacyDir, 'ui-2026-10-15T10-15-33-523Z-bca489'));
  const inbox = new Inbox(repo);
  expect((await inbox.list()).bundles.map(b => b.id)).toEqual(['2026-11-05-1300-zzz999', id]);

  await inbox.setStatus(markDone);
  await inbox.setStatus({ ...markDone, number: 2, state: 'rejected', comment: 'Out of scope.' });
  expect((await inbox.list()).bundles.map(b => b.id)).toEqual(['2026-11-05-1300-zzz999']);
});

test('question closes the note for the agent and stays visible as awaiting the owner', async () => {
  writeBundle(id);
  const inbox = new Inbox(repo);
  await inbox.setStatus({ ...markDone, state: 'question', comment: '16 or 24 px?' });
  expect((await inbox.list()).bundles[0]).toMatchObject({ open: [2], questions: [1] });
});

test('board drawing numbers count toward open and questions alongside notes', async () => {
  writeBundle(id, {
    uwagi: [{ numer: 1 }],
    plansza: {
      rysunki: [
        { id: 'r1', numer: 2, komentarz: 'Enlarge button', kreski: [] },
        { id: 'r0', numer: null, komentarz: 'goal', kreski: [] },
      ],
    },
  });
  const inbox = new Inbox(repo);
  expect((await inbox.list()).bundles[0]).toMatchObject({ open: [1, 2], statusFile: 'brak' });
  // Setting a drawing's status by number works just like a note, and a question shows up in `questions`.
  await inbox.setStatus({ ...markDone, number: 2, state: 'question', comment: 'Which button?' });
  expect((await inbox.list()).bundles[0]).toMatchObject({ open: [1], questions: [2] });
  // An unnumbered drawing (legacy board) is not a statusable item.
  await expect(inbox.setStatus({ ...markDone, number: 3 })).rejects.toThrow('number 3 does not exist in this bundle.');
});

test('status: write passes host validator, replaces prior entry, leaves no temp files', async () => {
  const dir = writeBundle(id);
  const inbox = new Inbox(repo);
  await inbox.setStatus(markDone);
  await inbox.setStatus({ ...markDone, comment: 'Second version.' });
  expect(await readStatus(repo, id)).toMatchObject({
    plik: 'jest',
    statusy: [{ numer: 1, stan: 'done', komentarz: 'Second version.' }],
    historyjka: [],
  });
  expect(readdirSync(dir).filter(n => n.endsWith('.tmp'))).toEqual([]);
});

test('status: concurrent calls do not drop entries', async () => {
  writeBundle(id);
  const inbox = new Inbox(repo);
  await Promise.all([inbox.setStatus(markDone), inbox.setStatus({ ...markDone, number: 2 })]);
  expect((await readStatus(repo, id)).statusy.map(e => e.numer)).toEqual([1, 2]);
});

test('story status stays separate from note numbers and preserves both', async () => {
  writeBundle(id, { uwagi: [{ numer: 1 }], historyjka: { zrzuty: [{ adnotacje: [{ numer: 7 }] }] } });
  const inbox = new Inbox(repo);
  await inbox.setStatus(markDone);
  await inbox.setStatus({ ...markDone, number: 7, story: true });
  const result = await readStatus(repo, id);
  expect(result.statusy.map(e => e.numer)).toEqual([1]);
  expect(result.historyjka.map(e => e.numer)).toEqual([7]);
});

test.each([
  ['number not in bundle', { number: 99 }, /does not exist/],
  ['fractional number', { number: 1.5 }, /integer/],
  ['unknown state', { state: 'acknowledged' }, /state must/],
  ['empty comment', { comment: '  ' }, /empty/],
  ['overlong comment', { comment: 'x'.repeat(501) }, /500/],
])('status rejects: %s without creating status.json', async (_label, patch, pattern) => {
  const dir = writeBundle(id);
  await expect(new Inbox(repo).setStatus({ ...markDone, ...patch })).rejects.toThrow(pattern);
  expect(existsSync(join(dir, 'status.json'))).toBe(false);
});

test('status does not overwrite an unreadable status.json', async () => {
  const dir = writeBundle(id);
  writeFileSync(join(dir, 'status.json'), '{ broken');
  await expect(new Inbox(repo).setStatus(markDone)).rejects.toThrow(/invalid/);
  expect(readFileSync(join(dir, 'status.json'), 'utf8')).toBe('{ broken');
  expect((await new Inbox(repo).list()).bundles[0]).toMatchObject({ id, statusFile: 'niepoprawny' });
});

test('path with .. is rejected before touching disk', async () => {
  writeBundle(id);
  await expect(new Inbox(repo).read('../../foreign')).rejects.toMatchObject({ code: 'id_niepoprawne' });
  await expect(new Inbox(repo).setStatus({ ...markDone, bundle: '../../foreign' })).rejects.toMatchObject({ code: 'id_niepoprawne' });
});

test('invalid .scratch (symlink or file) does not break listing when bundle lives in .herestt', async () => {
  const idH = '2026-11-05-1500-herest';
  const dir = join(repo, '.herestt', idH);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'uwagi.json'), JSON.stringify({ uwagi: [{ numer: 1 }] }));
  writeFileSync(join(dir, 'uwagi.md'), '# x\n');
  symlinkSync(base, join(repo, '.scratch'));
  await expect(new Inbox(repo).list()).resolves.toMatchObject({ bundles: [expect.objectContaining({ id: idH })] });
  rmSync(join(repo, '.scratch'));
  writeFileSync(join(repo, '.scratch'), 'not a dir');
  const afterFile = new Inbox(repo);
  await expect(afterFile.list()).resolves.toMatchObject({ bundles: [expect.objectContaining({ id: idH })] });
  await expect(afterFile.wait(20, undefined, 5)).resolves.toMatchObject({ bundles: [], timedOut: true });
});

test('setStatus errors name number, state, and comment', async () => {
  writeBundle(id);
  const inbox = new Inbox(repo);
  await expect(inbox.setStatus({ ...markDone, number: 1.5 })).rejects.toThrow(/number/);
  await expect(inbox.setStatus({ ...markDone, state: 'acknowledged' })).rejects.toThrow(/state/);
  await expect(inbox.setStatus({ ...markDone, comment: '  ' })).rejects.toThrow(/comment/);
});

test('symlinks: bundle dir, uwagi.md, and .scratch cannot escape the project', async () => {
  const foreign = join(base, 'foreign');
  mkdirSync(foreign, { recursive: true });
  writeFileSync(join(foreign, 'secret.md'), 'SECRET');

  const dir = writeBundle(id);
  rmSync(join(dir, 'uwagi.md'));
  symlinkSync(join(foreign, 'secret.md'), join(dir, 'uwagi.md'));
  await expect(new Inbox(repo).read(id)).rejects.toThrow();

  rmSync(dir, { recursive: true });
  symlinkSync(foreign, dir);
  await expect(new Inbox(repo).read(id)).rejects.toThrow();
  expect((await new Inbox(repo).list()).bundles).toEqual([]);
  await expect(new Inbox(repo).setStatus(markDone)).rejects.toThrow();
  expect(readdirSync(foreign)).toEqual(['secret.md']);

  rmSync(join(repo, '.scratch'), { recursive: true });
  symlinkSync(foreign, join(repo, '.scratch'));
  await expect(new Inbox(repo).list()).resolves.toMatchObject({ bundles: [] });
  expect(readdirSync(foreign)).toEqual(['secret.md']);
});

test('wait: pre-existing bundle is ignored, newly arrived bundle resolves wait once', async () => {
  writeBundle(id);
  const inbox = new Inbox(repo);
  await inbox.rememberExisting();
  expect(await inbox.wait(20, undefined, 5)).toMatchObject({ bundles: [], timedOut: true });

  const freshId = '2026-11-05-1400-nowa11';
  const waiting = inbox.wait(2000, undefined, 5);
  writeBundle(freshId);
  expect(await waiting).toMatchObject({ timedOut: false, bundles: [{ id: freshId, open: [1, 2] }] });
  expect(await inbox.wait(20, undefined, 5)).toMatchObject({ bundles: [], timedOut: true });
});

test('wait: list marks a bundle as seen, and AbortSignal cancels waiting', async () => {
  const inbox = new Inbox(repo);
  await inbox.rememberExisting();
  writeBundle(id);
  await inbox.list();
  expect(await inbox.wait(20, undefined, 5)).toMatchObject({ bundles: [] });

  const controller = new AbortController();
  const waiting = inbox.wait(60_000, controller.signal, 60_000);
  controller.abort();
  await expect(waiting).rejects.toThrow(/cancelled/i);
});

function createClient() {
  const sent: Record<string, any>[] = [];
  const server = new McpServer(new Inbox(repo), o => sent.push(o), 'test');
  return { sent, send: (msg: object) => server.handleLine(JSON.stringify(msg)), server };
}

test('protocol: initialize negotiates version, tools/list returns four tools, notification gets no reply', async () => {
  const { sent, send } = createClient();
  await send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  await send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  await send({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
  await send({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  await send({ jsonrpc: '2.0', id: 4, method: 'ping' });
  expect(sent.map(o => o.id)).toEqual([1, 2, 3, 4]);
  expect(sent[0]!.result.protocolVersion).toBe('2025-06-18');
  expect(sent[0]!.result.serverInfo).toEqual({ name: 'herestt', version: 'test' });
  expect(sent[1]!.result.protocolVersion).toBe('2025-11-25');
  const tools = sent[2]!.result.tools as { name: string; description: string }[];
  expect(tools.map(t => t.name)).toEqual(['notes_list', 'notes_read', 'notes_wait', 'notes_status']);
  const docs = [sent[0]!.result.instructions, ...tools.map(t => t.description)].join('\n');
  expect(docs).toContain("Here's the Thing extension");
  expect(docs).not.toContain('Tryb uwag extension');
  expect(docs).not.toContain('uwagi_');
  expect(docs).not.toContain('zrobione');
  expect(docs).toContain('bundles');
  expect(docs).toContain('timedOut');
  expect(docs).toContain('board.image');
  expect(docs).toContain('board.drawings');
  expect(sent[3]!.result).toEqual({});
});

test('protocol: JSON-RPC errors and tool errors returned with isError', async () => {
  const { sent, send, server } = createClient();
  await server.handleLine('{broken');
  await send({ jsonrpc: '2.0', id: 1, method: 'unknownMethod' });
  await send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'unknownTool' } });
  await send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'notes_read', arguments: { bundle: '../x' } } });
  await send({ jsonrpc: '2.0', id: 9, result: {} });
  await send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'uwagi_status', arguments: { bundle: id, number: 1, state: 'done', comment: 'x' } } });
  expect(sent.map(o => o.error?.code)).toEqual([-32700, -32601, -32602, undefined, -32602]);
  expect(sent[3]!.result.isError).toBe(true);
});

test('notes_status returns number, state, and comment, and board description tells caller to pass 1', async () => {
  writeBundle(id);
  const { sent, send } = createClient();
  await send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const tool = (sent[0]!.result.tools as { name: string; inputSchema: { properties: { board: { description: string } } } }[]).find(
    t => t.name === 'notes_status',
  );
  expect(tool!.inputSchema.properties.board.description).not.toContain('pass 0');
  expect(tool!.inputSchema.properties.board.description).toContain('pass 1');
  await send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'notes_status', arguments: { bundle: id, number: 1, state: 'done', comment: 'Done.' } } });
  expect(JSON.parse(sent[1]!.result.content[0].text)).toEqual({ number: 1, state: 'done', comment: 'Done.' });
});

test('protocol: full list -> read -> status round-trip', async () => {
  writeBundle(id);
  const { sent, send } = createClient();
  const call = (reqId: number, name: string, args: object = {}) => send({ jsonrpc: '2.0', id: reqId, method: 'tools/call', params: { name, arguments: args } });
  await call(1, 'notes_list');
  await call(2, 'notes_read', { bundle: id });
  await call(3, 'notes_status', { bundle: id, number: 1, state: 'done', comment: 'Fixed contrast.' });
  expect(JSON.parse(sent[0]!.result.content[0].text).bundles[0].id).toBe(id);
  expect(sent[1]!.result.content[0].text).toContain(`# Notes ${id}`);
  expect(sent[2]!.result.isError).toBeUndefined();
  expect((await readStatus(repo, id)).statusy).toHaveLength(1);
});

test('protocol: file with legacy state pytanie returns in questions; notes_status writes done and rejects zrobione', async () => {
  const dir = writeBundle(id);
  writeFileSync(join(dir, 'status.json'), JSON.stringify({ uwagi: [{ numer: 1, stan: 'pytanie', komentarz: '16 or 24?' }] }));
  const { sent, send } = createClient();
  const call = (reqId: number, name: string, args: object = {}) => send({ jsonrpc: '2.0', id: reqId, method: 'tools/call', params: { name, arguments: args } });
  await call(1, 'notes_list');
  const listed = JSON.parse(sent[0]!.result.content[0].text) as { bundles: { questions: number[]; open: number[] }[] };
  expect(listed.bundles[0]!.questions).toEqual([1]);
  expect(listed.bundles[0]!.open).toEqual([2]);
  await call(2, 'notes_status', { bundle: id, number: 2, state: 'done', comment: 'Second closed.' });
  expect(sent[1]!.result.isError).toBeUndefined();
  expect(JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8'))).toEqual({
    uwagi: [
      { numer: 1, stan: 'question', komentarz: '16 or 24?' },
      { numer: 2, stan: 'done', komentarz: 'Second closed.' },
    ],
  });
  const beforeReject = readFileSync(join(dir, 'status.json'), 'utf8');
  await call(3, 'notes_status', { bundle: id, number: 2, state: 'zrobione', comment: 'Not allowed.' });
  expect(sent[2]!.result.isError).toBe(true);
  expect(readFileSync(join(dir, 'status.json'), 'utf8')).toBe(beforeReject);
});

test('protocol: cancelled wait sends no reply and does not block other calls', async () => {
  const { sent, send } = createClient();
  const waiting = send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'notes_wait', arguments: { seconds: 60 } } });
  await send({ jsonrpc: '2.0', id: 2, method: 'ping' });
  expect(sent.map(o => o.id)).toEqual([2]);
  await send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } });
  await waiting;
  expect(sent.map(o => o.id)).toEqual([2]);
});

test('bundle with a board appears in list with sketch path; board status closes it without touching note statuses', async () => {
  const dir = writeBundle(id, { uwagi: [{ numer: 1 }], plansza: { id: 'p', obraz: { plik: 'plansza.png', tlo: 'strona' } } });
  const inbox = new Inbox(repo);
  let listed = await inbox.list();
  expect(listed.bundles[0]?.board).toEqual({ open: true, image: join(dir, 'plansza.png') });

  await inbox.setStatus(markDone);
  listed = await inbox.list();
  // Note closed, board still open: bundle remains pending.
  expect(listed.bundles[0]?.open).toEqual([]);
  expect(listed.bundles[0]?.board?.open).toBe(true);

  await inbox.setStatus({ bundle: id, number: 0, state: 'done', comment: 'Sketch reviewed.', board: true });
  expect((await inbox.list()).bundles).toEqual([]);
  expect((await readStatus(repo, id)).statusy.map(e => e.numer)).toEqual([1]);

  // A subsequent note status update does not lose the board status.
  await inbox.setStatus({ ...markDone, comment: 'Adjusted again.' });
  expect((await inbox.list()).bundles).toEqual([]);
});

test('board-only bundle without strokes is still open work with null image; board status on a boardless bundle fails', async () => {
  writeBundle(id, { uwagi: [], plansza: { id: 'p' } });
  const inbox = new Inbox(repo);
  expect((await inbox.list()).bundles[0]?.board).toEqual({ open: true, image: null });
  writeBundle('2026-11-05-1300-abc123', { uwagi: [{ numer: 1 }] });
  await expect(inbox.setStatus({ bundle: '2026-11-05-1300-abc123', number: 0, state: 'done', comment: 'x', board: true })).rejects.toThrow(
    'This bundle has no board.',
  );
});

test('bundle without a board omits the board field', async () => {
  writeBundle(id);
  expect((await new Inbox(repo).list()).bundles[0]).not.toHaveProperty('board');
});

const waitMarker = join(repo, '.herestt', '.agent-czeka');

test('R5: wait refreshes the wait marker at most once every 3 s', async () => {
  const inbox = new Inbox(repo);
  await inbox.wait(10, undefined, 1);
  expect(existsSync(waitMarker)).toBe(true);
  expect(existsSync(join(repo, '.scratch'))).toBe(false);
  const old = new Date(Date.now() - 60_000);
  utimesSync(waitMarker, old, old);
  await inbox.wait(10, undefined, 1);
  // Second wait on the same inbox within the 3 s throttle window does not touch the marker.
  expect(statSync(waitMarker).mtimeMs).toBeLessThan(Date.now() - 30_000);
  await new Inbox(repo).wait(10, undefined, 1);
  expect(statSync(waitMarker).mtimeMs).toBeGreaterThan(Date.now() - 5_000);
});

test('R5: wait before first save creates .herestt with .gitignore and does not follow a symlink at that leaf', async () => {
  await new Inbox(repo).wait(10, undefined, 1);
  expect(existsSync(waitMarker)).toBe(true);
  expect(readFileSync(join(repo, '.herestt', '.gitignore'), 'utf8')).toContain('*');
  expect(existsSync(join(repo, '.scratch'))).toBe(false);
  rmSync(join(repo, '.herestt'), { recursive: true, force: true });
  const foreign = join(base, 'foreign-wait');
  mkdirSync(foreign, { recursive: true });
  symlinkSync(foreign, join(repo, '.herestt'));
  await new Inbox(repo).wait(10, undefined, 1).catch(() => undefined);
  expect(readdirSync(foreign)).toEqual([]);
  rmSync(join(repo, '.herestt'));
});

test('R5: wait does not fail when the wait marker cannot be written', async () => {
  const dir = join(repo, '.herestt');
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o500);
  try {
    expect(await new Inbox(repo).wait(10, undefined, 1)).toMatchObject({ timedOut: true });
  } finally {
    chmodSync(dir, 0o700);
  }
  expect(existsSync(waitMarker)).toBe(false);
});

test('R6: wait, list, and read write odebrane.json; list does not mark bundles it omits', async () => {
  const inbox = new Inbox(repo);
  mkdirSync(legacyDir, { recursive: true });
  const freshId = '2026-11-05-1300-nowa11';
  const waiting = inbox.wait(5_000, undefined, 10);
  const freshDir = writeBundle(freshId);
  expect(await waiting).toMatchObject({ timedOut: false });
  const received = JSON.parse(readFileSync(join(freshDir, 'odebrane.json'), 'utf8')) as { czas: string };
  expect(Number.isNaN(Date.parse(received.czas))).toBe(false);

  const openDir = writeBundle(id);
  const closedId = '2026-11-05-1100-zamkn1';
  const closedDir = writeBundle(closedId, { uwagi: [{ numer: 1 }] });
  await new Inbox(repo).setStatus({ ...markDone, bundle: closedId });
  await new Inbox(repo).list();
  expect(existsSync(join(openDir, 'odebrane.json'))).toBe(true);
  expect(existsSync(join(closedDir, 'odebrane.json'))).toBe(false);

  const readDir = writeBundle('2026-11-05-1400-czyt11');
  await new Inbox(repo).read('2026-11-05-1400-czyt11');
  expect(existsSync(join(readDir, 'odebrane.json'))).toBe(true);
});

test('R6: existing odebrane.json is never overwritten and symlinks are never followed', async () => {
  const dir = writeBundle(id);
  writeFileSync(join(dir, 'odebrane.json'), '{"czas":"2020-01-01T00:00:00.000Z"}');
  await new Inbox(repo).read(id);
  expect(readFileSync(join(dir, 'odebrane.json'), 'utf8')).toBe('{"czas":"2020-01-01T00:00:00.000Z"}');
  const linkedDir = writeBundle('2026-11-05-1500-symlk1');
  const foreign = join(base, 'foreign-received.json');
  writeFileSync(foreign, 'foreign');
  symlinkSync(foreign, join(linkedDir, 'odebrane.json'));
  await new Inbox(repo).read('2026-11-05-1500-symlk1');
  expect(readFileSync(foreign, 'utf8')).toBe('foreign');
});
