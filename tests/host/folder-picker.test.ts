import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { handleRequest, type HostContext } from '../../src/host/dispatcher';
import { osascriptChooseFolder } from '../../src/host/exec';
import { chooseFolder } from '../../src/host/project';
import { initRepo, realBinaries, tempDir } from './helpers';

const base = tempDir();
const ID = 'hlpoejokkmdlocmplaodddcgcimfmpoi';
let counter = 0;

/**
 * Fake osascript: records argv and replays a canned response or sleeps.
 * Proves our side (argv, exit codes, timeout) without opening a real dialog.
 */
function fakeOsascript(exitCode: number, stdout: string, stderr: string, sleepMs = 0): { path: string; record: string } {
  const dir = join(base, `osascript-${counter++}`);
  mkdirSync(dir);
  const record = join(dir, 'invocation.json');
  const path = join(dir, 'osascript');
  writeFileSync(
    path,
    `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(record)}, JSON.stringify(process.argv.slice(2)));\n` +
      `setTimeout(()=>{process.stdout.write(${JSON.stringify(stdout)});process.stderr.write(${JSON.stringify(stderr)});process.exit(${exitCode})},${sleepMs});\n`,
  );
  chmodSync(path, 0o755);
  return { path, record };
}

describe('osascriptChooseFolder', () => {
  it('returns the path without trailing slash and passes prompt after `--`, not inside the script', async () => {
    const fake = fakeOsascript(0, '/home/someone/dev/project/\n', '');
    const prompt = 'Choose "folder" -x; do shell script "rm -rf /"';
    expect(await osascriptChooseFolder(fake.path, prompt, 5000)).toBe('/home/someone/dev/project');
    const argv = JSON.parse(readFileSync(fake.record, 'utf8')) as string[];
    expect(argv.slice(-2)).toEqual(['--', prompt]);
    const script = argv.filter((_, i) => argv[i - 1] === '-e').join('\n');
    expect(script).not.toContain('rm -rf');
    expect(script).toContain('choose folder with prompt (item 1 of argv)');
  });

  it('keeps filesystem root as "/"', async () => {
    expect(await osascriptChooseFolder(fakeOsascript(0, '/\n', '').path, 'x', 5000)).toBe('/');
  });

  it('cancellation (-128) returns null, not an error', async () => {
    const fake = fakeOsascript(1, '', '0:5: execution error: User canceled. (-128)\n');
    expect(await osascriptChooseFolder(fake.path, 'x', 5000)).toBeNull();
  });

  it('any other osascript error maps to wewnetrzny', async () => {
    const fake = fakeOsascript(1, '', 'syntax error (-2741)\n');
    await expect(osascriptChooseFolder(fake.path, 'x', 5000)).rejects.toMatchObject({ code: 'wewnetrzny' });
  });

  it('timeout kills the process and reports wewnetrzny with the timeout duration', async () => {
    const fake = fakeOsascript(0, '/x\n', '', 10_000);
    await expect(osascriptChooseFolder(fake.path, 'x', 150)).rejects.toMatchObject({
      code: 'wewnetrzny',
      message: expect.stringContaining('timed out after 150'),
    });
  });

  it('empty output with exit code 0 is an error, not an empty folder selection', async () => {
    await expect(osascriptChooseFolder(fakeOsascript(0, '\n', '').path, 'x', 5000)).rejects.toMatchObject({ code: 'wewnetrzny' });
  });
});

describe('chooseFolder (validation)', () => {
  const bins = { ...realBinaries(), osascript: fakeOsascript(0, '/a/b/\n', '').path };

  it.each([[42], [''], ['x'.repeat(201)], ['a\0b'], [undefined]])('invalid prompt %j -> zadanie_niepoprawne', async prompt => {
    await expect(chooseFolder(bins, prompt)).rejects.toMatchObject({ code: 'zadanie_niepoprawne' });
  });

  describe('outside macOS', () => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
    afterEach(() => Object.defineProperty(process, 'platform', original));

    it('without an explicit binary rejects like an older host (zadanie_niepoprawne)', async () => {
      Object.defineProperty(process, 'platform', { value: 'linux' });
      await expect(chooseFolder(realBinaries(), 'x')).rejects.toMatchObject({ code: 'zadanie_niepoprawne' });
    });
  });
});

describe('wybierz_folder request in dispatcher', () => {
  const dir = join(base, 'conf');
  mkdirSync(dir, { mode: 0o700 });
  const makeCtx = (osascript: string): HostContext => ({
    dir,
    config: { wersja: 1, idWtyczki: ID, binarki: { ...realBinaries(), osascript } },
  });
  const request = (extra: object = {}) => ({ typ: 'wybierz_folder', prompt: 'Choose', wersja: 2, idZadania: 'r1', zakres: { od: 2, do: 2 }, ...extra });

  it('selection -> ok with folder; cancel -> folder null', async () => {
    expect(await handleRequest(makeCtx(fakeOsascript(0, '/x/y/\n', '').path), request())).toMatchObject({ ok: true, typ: 'wybierz_folder', folder: '/x/y' });
    expect(await handleRequest(makeCtx(fakeOsascript(1, '', '(-128)').path), request())).toMatchObject({ ok: true, typ: 'wybierz_folder', folder: null });
  });

  it('osascript error -> ok:false wewnetrzny', async () => {
    expect(await handleRequest(makeCtx(fakeOsascript(1, '', 'boom').path), request())).toMatchObject({ ok: false, kod: 'wewnetrzny' });
  });

  it('missing directory returns projekt_nie_istnieje and non-git returns projekt_nie_git (distinct codes)', async () => {
    const ctx = makeCtx('/usr/bin/false');
    const map = (projekt: string) => handleRequest(ctx, { typ: 'mapuj', origin: 'https://example.test', projekt, wersja: 2, idZadania: 'r2', zakres: { od: 2, do: 2 } });
    const nonGit = join(base, 'non-git');
    mkdirSync(nonGit);
    expect(await map(join(base, 'missing'))).toMatchObject({ ok: false, kod: 'projekt_nie_istnieje' });
    expect(await map(nonGit)).toMatchObject({ ok: false, kod: 'projekt_nie_git' });
  });

  it('repository subdirectory: error carries the repository root', async () => {
    const repo = initRepo(base, 'repo-root');
    mkdirSync(join(repo, 'src'));
    const res = await handleRequest(makeCtx('/usr/bin/false'), {
      typ: 'mapuj',
      origin: 'https://example.test',
      projekt: join(repo, 'src'),
      wersja: 2,
      idZadania: 'r3',
      zakres: { od: 2, do: 2 },
    });
    expect(res).toMatchObject({ ok: false, kod: 'projekt_nie_toplevel', korzen: repo });
  });
});
