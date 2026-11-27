import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { saveMapping } from '../../src/host/mappings';
import { isInside, mapOrigin, parseOrigin, projectForOrigin, resolveOrigin, verifyProject } from '../../src/host/project';
import { initRepo, realBinaries, tempDir } from './helpers';

const base = tempDir();
const b = realBinaries();
const processes: ChildProcess[] = [];
afterAll(() => processes.forEach(p => p.kill()));

/** Real listening process with the given cwd — matches how `resolveOrigin` sees `next dev` or Vite. */
async function startServer(cwd: string, host: string, port = 0): Promise<{ port: number; proc: ChildProcess }> {
  const proc = spawn(
    process.execPath,
    ['-e', `const s=require('http').createServer().listen(${port},${JSON.stringify(host)},()=>console.log(s.address().port))`],
    { cwd },
  );
  processes.push(proc);
  const boundPort = await new Promise<number>(resolve => proc.stdout!.once('data', d => resolve(Number(String(d).trim()))));
  return { port: boundPort, proc };
}

let counter = 0;
function configDir(): string {
  const dir = join(base, `cfg-${counter++}`);
  mkdirSync(dir, { mode: 0o700 });
  return dir;
}

describe('isInside', () => {
  it('checks path-segment boundaries rather than raw string prefixes', () => {
    expect(isInside('/a/proj', '/a/proj/src')).toBe(true);
    expect(isInside('/a/proj', '/a/proj')).toBe(true);
    expect(isInside('/a/proj', '/a/proj-2')).toBe(false);
  });
});

describe('verifyProject', () => {
  const repo = initRepo(base, 'repo');
  mkdirSync(join(repo, 'src'));

  it('accepts git toplevel, including through a symlink (returns realpath)', async () => {
    symlinkSync(repo, join(base, 'link'));
    expect(await verifyProject(b, join(base, 'link'))).toBe(repo);
  });

  it.each([
    ['relative path', 'repo', 'zadanie_niepoprawne'],
    ['path with NUL byte', `${repo}\0x`, 'zadanie_niepoprawne'],
    ['overlong path', `/${'a'.repeat(2000)}`, 'zadanie_niepoprawne'],
    ['non-string', 42, 'zadanie_niepoprawne'],
    ['nonexistent dir', join(base, 'missing'), 'projekt_nie_istnieje'],
    ['repo subdirectory', join(repo, 'src'), 'projekt_nie_toplevel'],
    ['`..` escaping repo', join(repo, 'src', '..', '..'), 'projekt_nie_git'],
  ])('rejects %s', async (_desc, input, code) => {
    await expect(verifyProject(b, input)).rejects.toMatchObject({ code });
  });
});

describe('parseOrigin', () => {
  it.each([
    ['http://localhost:3000', true, 3000],
    ['http://127.0.0.1:5173', true, 5173],
    ['http://[::1]:8080', true, 8080],
    ['http://app.localhost:3000', true, 3000],
    ['https://staging.example.com', false, 443],
    ['http://localhost', true, 80],
  ])('%s -> local=%s port=%s', (origin, local, port) => {
    expect(parseOrigin(origin)).toMatchObject({ origin, local, port });
  });

  it.each([
    'file:///etc',
    'chrome://extensions',
    'http://localhost:3000/page',
    'http://a@localhost:3000',
    'http://LOCALHOST:3000',
    'javascript:alert(1)',
    '',
    'x'.repeat(3000),
    null,
  ])('rejects %s', origin => {
    expect(() => parseOrigin(origin)).toThrow(expect.objectContaining({ code: 'origin_niepoprawny' }));
  });
});

describe('resolveOrigin + mapOrigin (rule H3)', () => {
  const repoA = initRepo(base, 'app-a');
  const repoB = initRepo(base, 'app-b');
  mkdirSync(join(repoA, 'apps', 'web'), { recursive: true });

  it('first localhost use: proposes from lsof without a project; after mapOrigin returns mapping directly', async () => {
    const cfg = configDir();
    const { port } = await startServer(join(repoA, 'apps', 'web'), '127.0.0.1');
    const origin = `http://localhost:${port}`;
    expect(await resolveOrigin(b, cfg, origin)).toEqual({ projekt: null, zrodlo: 'lsof', kandydaci: [repoA] });
    await expect(projectForOrigin(b, cfg, origin)).rejects.toMatchObject({ code: 'projekt_nieznany' });

    expect(await mapOrigin(b, cfg, origin, repoA)).toBe(repoA);
    expect(await resolveOrigin(b, cfg, origin)).toEqual({ projekt: repoA, zrodlo: 'mapowanie', kandydaci: [repoA] });
    expect(await projectForOrigin(b, cfg, origin)).toBe(repoA);
  });

  it('server on port switched repo -> saved mapping ignored, proposes again with a specific message', async () => {
    const cfg = configDir();
    const a = await startServer(repoA, '127.0.0.1');
    const origin = `http://localhost:${a.port}`;
    await mapOrigin(b, cfg, origin, repoA);
    a.proc.kill();
    await new Promise(r => a.proc.once('exit', r));
    await startServer(repoB, '127.0.0.1', a.port);
    expect(await resolveOrigin(b, cfg, origin)).toEqual({ projekt: null, zrodlo: 'lsof', kandydaci: [repoB] });
    await expect(projectForOrigin(b, cfg, origin)).rejects.toMatchObject({
      code: 'projekt_nieznany',
      message: expect.stringContaining('different repository'),
    });
  });

  it('server stopped and port idle -> saved mapping still applies (W3)', async () => {
    const cfg = configDir();
    const a = await startServer(repoA, '127.0.0.1');
    const origin = `http://localhost:${a.port}`;
    await mapOrigin(b, cfg, origin, repoA);
    a.proc.kill();
    await new Promise(r => a.proc.once('exit', r));
    expect(await resolveOrigin(b, cfg, origin)).toEqual({ projekt: repoA, zrodlo: 'mapowanie', kandydaci: [] });
    expect(await projectForOrigin(b, cfg, origin)).toBe(repoA);
  });

  it('two processes on the same port (IPv4 + IPv6) from different repos -> returns both candidates without guessing', async () => {
    const cfg = configDir();
    const { port } = await startServer(repoA, '127.0.0.1');
    await startServer(repoB, '::1', port);
    const origin = `http://localhost:${port}`;
    await mapOrigin(b, cfg, origin, repoA);
    expect(await resolveOrigin(b, cfg, origin)).toEqual({ projekt: null, zrodlo: 'lsof', kandydaci: [repoA, repoB].sort() });
  });

  it('mapOrigin for localhost rejects a repo whose server is not running on the port', async () => {
    const cfg = configDir();
    const { port } = await startServer(repoA, '127.0.0.1');
    await expect(mapOrigin(b, cfg, `http://localhost:${port}`, repoB)).rejects.toMatchObject({ code: 'projekt_nieznany' });
  });

  it('remote origin: brak -> mapOrigin -> mapowanie; mappings file has mode 0600', async () => {
    const cfg = configDir();
    const origin = 'https://staging.example.com';
    expect(await resolveOrigin(b, cfg, origin)).toEqual({ projekt: null, zrodlo: 'brak', kandydaci: [] });
    await mapOrigin(b, cfg, origin, repoB);
    expect(await projectForOrigin(b, cfg, origin)).toBe(repoB);
    expect(statSync(join(cfg, 'mapowania.json')).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(join(cfg, 'mapowania.json'), 'utf8'))).toEqual({ wersja: 1, mapowania: { [origin]: repoB } });
  });

  it('mapped project that is no longer a git repo is rejected', async () => {
    const cfg = configDir();
    const notRepo = join(base, 'former-repo');
    mkdirSync(notRepo);
    writeFileSync(join(cfg, 'mapowania.json'), JSON.stringify({ wersja: 1, mapowania: { 'https://x.example': notRepo } }));
    chmodSync(join(cfg, 'mapowania.json'), 0o600);
    await expect(projectForOrigin(b, cfg, 'https://x.example')).rejects.toMatchObject({ code: 'projekt_nie_git' });
  });

  it('damaged mappings file is an error, not a silent reset', async () => {
    const cfg = configDir();
    writeFileSync(join(cfg, 'mapowania.json'), '{broken');
    await expect(resolveOrigin(b, cfg, 'https://x.example')).rejects.toMatchObject({ code: 'konfiguracja' });
  });
});

describe('blind lsof does not trust saved mapping (W3)', () => {
  const repoC = initRepo(base, 'app-c');
  const repoD = initRepo(base, 'app-d');

  /** Fake lsof script helper. */
  function blindLsof(script: string): string {
    const scriptPath = join(base, `lsof-${Math.random().toString(36).slice(2)}`);
    writeFileSync(scriptPath, `#!/bin/sh\n${script}`);
    chmodSync(scriptPath, 0o755);
    return scriptPath;
  }

  it('exit code other than 0/1: throws error instead of trusting saved mapping', async () => {
    const cfg = configDir();
    const { port } = await startServer(repoC, '127.0.0.1');
    const origin = `http://localhost:${port}`;
    await mapOrigin(b, cfg, origin, repoC);
    const blind = { ...b, lsof: blindLsof('exit 3') };
    await expect(resolveOrigin(blind, cfg, origin)).rejects.toMatchObject({ code: 'wewnetrzny' });
    await expect(projectForOrigin(blind, cfg, origin)).rejects.toMatchObject({ code: 'wewnetrzny' });
  });

  it('live foreign server with unreadable PID cwd: unknown candidates, mapping is not trusted', async () => {
    const cfg = configDir();
    const { port } = await startServer(repoD, '127.0.0.1');
    const origin = `http://localhost:${port}`;
    await saveMapping(cfg, origin, repoC); // Stale mapping says repoC, actual server serves repoD.
    const blind = {
      ...b,
      lsof: blindLsof(`
      for a in "$@"; do [ "$a" = "-Fp" ] && { echo p99999; exit 0; }; done
      case "$*" in *"-p 99999"*) exit 1;; esac
      exit 1`),
    };
    expect(await resolveOrigin(blind, cfg, origin)).toEqual({ projekt: null, zrodlo: 'lsof', kandydaci: [] });
    await expect(projectForOrigin(blind, cfg, origin)).rejects.toMatchObject({ code: 'projekt_nieznany' });
  });

  it('one readable PID matching mapping plus one unreadable PID: mapping is not trusted', async () => {
    const cfg = configDir();
    const { port, proc } = await startServer(repoC, '127.0.0.1');
    const origin = `http://localhost:${port}`;
    await saveMapping(cfg, origin, repoC);
    const realLsof = realBinaries().lsof;
    const blind = {
      ...b,
      lsof: blindLsof(`
      for a in "$@"; do [ "$a" = "-Fp" ] && { echo p${proc.pid}; echo p99999; exit 0; }; done
      case "$*" in *"-p 99999"*) exit 1;; *) exec ${realLsof} "$@";; esac`),
    };
    expect(await resolveOrigin(blind, cfg, origin)).toEqual({ projekt: null, zrodlo: 'lsof', kandydaci: [repoC] });
    await expect(projectForOrigin(blind, cfg, origin)).rejects.toMatchObject({ code: 'projekt_nieznany' });
  });
});
