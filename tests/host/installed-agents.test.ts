import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Config } from '../../src/host/config';
import { handleRequest } from '../../src/host/dispatcher';
import { registeredAgents } from '../../src/host/installed-agents';
import { tempDir } from './helpers';

/** S-32 phase 1 (R1–R3): ping carries only the registered agents from the install journal. */

const base = tempDir();
let counter = 0;

function dirWithJournal(content?: string | object): string {
  const dir = join(base, `d${counter++}`);
  mkdirSync(dir);
  if (content !== undefined) writeFileSync(join(dir, 'instalacja.json'), typeof content === 'string' ? content : JSON.stringify(content));
  return dir;
}

const journal = (kroki: unknown, stan = 'zapis') => ({
  wersja: 1,
  idWtyczki: 'a'.repeat(32),
  wybor: { przegladarki: ['chrome'], agenci: [] },
  kroki,
  stan,
});
const mcp = (cel: string, ok = true) => ({ rodzaj: 'mcp', cel, ok });

const CONFIG = { wersja: 1, idWtyczki: 'a'.repeat(32), binarki: { git: '/usr/bin/git', lsof: '/usr/sbin/lsof' } } as Config;
const ping = (dir: string) => handleRequest({ dir, config: CONFIG }, { wersja: 2, idZadania: 'p1', typ: 'ping', zakres: { od: 2, do: 2 } });

describe('registeredAgents (R1–R3)', () => {
  it('R1: ok mcp step yields the agent in stable order without duplicates', async () => {
    const dir = dirWithJournal(journal([mcp('codex'), { rodzaj: 'plik', cel: '/x', ok: true }, mcp('claude'), mcp('claude')]));
    expect(await registeredAgents(dir)).toEqual(['claude', 'codex']);
  });

  it('R1: ping carries agenci and leaks no paths from the journal', async () => {
    const dir = dirWithJournal(journal([{ rodzaj: 'plik', cel: '/home/someone/.config/herestt/host.mjs', ok: true }, mcp('claude')]));
    const res = await ping(dir);
    expect(res).toMatchObject({ ok: true, typ: 'ping', agenci: ['claude'] });
    expect(JSON.stringify(res)).not.toContain('/home/');
  });

  it('R2: missing journal, bad JSON, wrong shape, non-object: returns null and ping still succeeds', async () => {
    const cases: Array<string | object | undefined> = [undefined, '{not json', '[]', '"x"', 'null', { wersja: 1, stan: 'zapis' }, journal('not-array')];
    for (const content of cases) {
      const dir = dirWithJournal(content);
      expect(await registeredAgents(dir)).toBeNull();
      const res = await ping(dir);
      expect(res).toMatchObject({ ok: true, typ: 'ping' });
      expect(res).not.toHaveProperty('agenci');
    }
  });

  it('R2: symlink, directory instead of file, and file over 256 KB return null', async () => {
    const target = dirWithJournal(journal([mcp('claude')]));
    const link = dirWithJournal();
    symlinkSync(join(target, 'instalacja.json'), join(link, 'instalacja.json'));
    expect(await registeredAgents(link)).toBeNull();

    const dirAsFile = dirWithJournal();
    mkdirSync(join(dirAsFile, 'instalacja.json'));
    expect(await registeredAgents(dirAsFile)).toBeNull();

    const oversized = dirWithJournal(
      journal([mcp('claude'), ...Array.from({ length: 20_000 }, () => ({ rodzaj: 'plik', cel: '/aaaaaaaaaaaaaaaa', ok: true }))]),
    );
    expect(await registeredAgents(oversized)).toBeNull();
  });

  it('R2: unknown agent, non-ok step, and garbage steps are filtered out', async () => {
    const dir = dirWithJournal(
      journal([mcp('evil'), mcp('codex', false), null, 5, 'x', { rodzaj: 'mcp', cel: 7, ok: true }, { rodzaj: 'mcp', cel: 'claude', ok: 'yes' }, mcp('claude')]),
    );
    expect(await registeredAgents(dir)).toEqual(['claude']);
  });

  it('R3: journal without mcp steps returns [], and a reverted journal returns [] despite steps', async () => {
    expect(await registeredAgents(dirWithJournal(journal([{ rodzaj: 'plik', cel: '/x', ok: true }])))).toEqual([]);
    expect(await registeredAgents(dirWithJournal(journal([mcp('claude')], 'cofniecie')))).toEqual([]);
    expect(await ping(dirWithJournal(journal([], 'czesciowy')))).toMatchObject({ ok: true, agenci: [] });
  });
});
