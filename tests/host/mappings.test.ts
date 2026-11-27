import { fork } from 'node:child_process';
import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { expect, test } from 'vitest';
import { loadMappings, reclaimStaleLock, saveMapping } from '../../src/host/mappings';
import { tempDir } from './helpers';

const dir = tempDir();

test('two processes with a barrier after the first read preserve both origins', async () => {
  writeFileSync(join(dir, 'mapowania.json'), JSON.stringify({ wersja: 1, mapowania: {} }));
  const modulePath = join(dir, 'mappings.mjs');
  await build({
    entryPoints: [join(import.meta.dirname, '../../src/host/mappings.ts')],
    outfile: modulePath,
    bundle: true,
    platform: 'node',
    format: 'esm',
    logLevel: 'silent',
  });
  const children: ReturnType<typeof fork>[] = [];
  function start(role: string, origin: string) {
    const child = fork(join(import.meta.dirname, 'fixtures/mappings-worker.mjs'), [pathToFileURL(modulePath).href, dir, role, origin], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    children.push(child);
    const ready = new Promise<void>((resolve, reject) =>
      child.on('message', msg => {
        if (msg === 'read' || msg === 'locked') resolve();
        if (typeof msg === 'object' && msg && 'error' in msg) reject(new Error(String(msg.error)));
      }),
    );
    const done = new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', code => (code === 0 ? resolve() : reject(new Error(`Process ${role}: ${code}`))));
    });
    return { child, ready, done };
  }
  try {
    const a = start('first', 'https://a.test');
    await a.ready;
    const b = start('second', 'https://b.test');
    await b.ready;
    a.child.send('release');
    await Promise.all([a.done, b.done]);
    expect(await loadMappings(dir)).toEqual(
      new Map([
        ['https://a.test', '/repo/first'],
        ['https://b.test', '/repo/second'],
      ]),
    );
  } finally {
    children.forEach(p => p.kill());
  }
}, 15_000);

test('read error releases its own lock so the file can be fixed', async () => {
  writeFileSync(join(dir, 'mapowania.json'), '{');
  await expect(saveMapping(dir, 'https://a.test', '/repo')).rejects.toThrow('damaged');
  writeFileSync(join(dir, 'mapowania.json'), JSON.stringify({ wersja: 1, mapowania: {} }));
  await saveMapping(dir, 'https://a.test', '/repo');
  expect((await loadMappings(dir)).get('https://a.test')).toBe('/repo');
});

test('stale lock from a killed process (old mtime) is reclaimed (H1)', async () => {
  const sub = join(dir, 'stale-lock');
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(sub, 'mapowania.json'), JSON.stringify({ wersja: 1, mapowania: {} }));
  const lock = join(sub, 'mapowania.json.lock');
  mkdirSync(lock);
  const old = new Date(Date.now() - 20_000);
  utimesSync(lock, old, old);
  await saveMapping(sub, 'https://a.test', '/repo');
  expect((await loadMappings(sub)).get('https://a.test')).toBe('/repo');
}, 15_000);

test('fresh lock blocks writes and error message includes the lock path (H1)', async () => {
  const sub = join(dir, 'fresh-lock');
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(sub, 'mapowania.json'), JSON.stringify({ wersja: 1, mapowania: {} }));
  mkdirSync(join(sub, 'mapowania.json.lock'));
  await expect(saveMapping(sub, 'https://a.test', '/repo')).rejects.toThrow('mapowania.json.lock');
}, 15_000);

test('reclaimStaleLock removes a stale lock and leaves a fresh one untouched (Z2)', async () => {
  const oldLock = join(dir, 'lock-old');
  mkdirSync(oldLock);
  const old = new Date(Date.now() - 20_000);
  utimesSync(oldLock, old, old);
  expect(await reclaimStaleLock(oldLock)).toBe(true);
  expect(existsSync(oldLock)).toBe(false);

  const freshLock = join(dir, 'lock-fresh');
  mkdirSync(freshLock);
  expect(await reclaimStaleLock(freshLock)).toBe(false);
  expect(existsSync(freshLock)).toBe(true);
});
