import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  gitIsIgnored,
  gitToplevel,
  hcAgent,
  hcList,
  hcScreen,
  hcSend,
  herdrAgent,
  herdrListAgents,
  herdrPrompt,
  lsofCwd,
  lsofListening,
} from '../../src/host/exec';
import { initRepo, realBinaries, tempDir } from './helpers';

const base = tempDir();

/**
 * Fake herdr: records the argv and env it received, then replays a recorded
 * response. Verifies only our side (argv, env, error parsing); real herdr
 * behavior is verified by E2E tests.
 */
function fakeHerdr(exitCode: number, stdout: string, stderr: string): { scriptPath: string; recordPath: string } {
  const dir = join(base, `herdr-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir);
  const recordPath = join(dir, 'call.json');
  const scriptPath = join(dir, 'herdr');
  writeFileSync(
    scriptPath,
    `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({argv: process.argv.slice(2), env: process.env}));\n` +
      `process.stdout.write(${JSON.stringify(stdout)}); process.stderr.write(${JSON.stringify(stderr)}); process.exit(${exitCode});\n`,
  );
  chmodSync(scriptPath, 0o755);
  return { scriptPath, recordPath };
}

describe('git', () => {
  it('returns toplevel from a subdirectory and null outside a repo', async () => {
    const repo = initRepo(base, 'repo');
    mkdirSync(join(repo, 'a', 'b'), { recursive: true });
    const b = realBinaries();
    expect(await gitToplevel(b, join(repo, 'a', 'b'))).toBe(repo);
    const outside = join(base, 'no-git');
    mkdirSync(outside);
    expect(await gitToplevel(b, outside)).toBeNull();
  });

  it('check-ignore distinguishes ignored paths from tracked/visible paths', async () => {
    const repo = initRepo(base, 'repo-ign');
    writeFileSync(join(repo, '.gitignore'), 'hidden/\n');
    const b = realBinaries();
    expect(await gitIsIgnored(b, repo, 'hidden/x.md')).toBe(true);
    expect(await gitIsIgnored(b, repo, 'visible/x.md')).toBe(false);
  });
});

describe('lsof', () => {
  const processes: ChildProcess[] = [];
  afterAll(() => processes.forEach(p => p.kill()));

  it('finds the PID of a listening process and its cwd', async () => {
    const cwd = join(base, 'server');
    mkdirSync(cwd);
    const proc = spawn(process.execPath, ['-e', "const s=require('http').createServer().listen(0,'127.0.0.1',()=>console.log(s.address().port))"], { cwd });
    processes.push(proc);
    const port = await new Promise<number>(resolve => proc.stdout!.once('data', d => resolve(Number(String(d).trim()))));
    const b = realBinaries();
    const pids = await lsofListening(b, port);
    expect(pids).toEqual([proc.pid]);
    expect(await lsofCwd(b, proc.pid!)).toBe(cwd);
  });

  it('returns an empty list for a port with no listener', async () => {
    expect(await lsofListening(realBinaries(), 1)).toEqual([]);
  });

  it('exit code other than 0 or 1 throws an error instead of returning an empty port', async () => {
    const blind = join(base, `lsof-${Math.random().toString(36).slice(2)}`);
    writeFileSync(blind, '#!/bin/sh\nexit 3\n');
    chmodSync(blind, 0o755);
    await expect(lsofListening({ ...realBinaries(), lsof: blind }, 3000)).rejects.toMatchObject({ code: 'wewnetrzny' });
  });
});

describe('herdr (fake herdr replaying recorded 2026-10-09 responses)', () => {
  it('prompt: passes exactly 4 arguments with shell metacharacters verbatim and no `--`', async () => {
    const f = fakeHerdr(0, '{"id":"cli:agent:prompt","result":{"type":"agent_prompted"}}', '');
    const text = 'Notes: $(whoami) `id` ; | & "x" --wait\nline2';
    const res = await herdrPrompt({ ...realBinaries(), herdr: f.scriptPath }, 'w4N:p7', text);
    expect(res.ok).toBe(true);
    const recorded = JSON.parse(readFileSync(f.recordPath, 'utf8')) as { argv: string[]; env: Record<string, string> };
    expect(recorded.argv).toEqual(['agent', 'prompt', 'w4N:p7', text]);
  });

  it('child processes do not inherit HERDR_* or GIT_* from host env', async () => {
    const f = fakeHerdr(0, '{}', '');
    process.env.HERDR_PANE_ID = 'w9:p9';
    process.env.GIT_DIR = '/bad';
    try {
      await herdrAgent({ ...realBinaries(), herdr: f.scriptPath }, 'w1:p1');
    } finally {
      delete process.env.HERDR_PANE_ID;
      delete process.env.GIT_DIR;
    }
    const env = (JSON.parse(readFileSync(f.recordPath, 'utf8')) as { env: Record<string, string> }).env;
    expect(Object.keys(env).filter(k => k.startsWith('HERDR_') || k === 'GIT_DIR')).toEqual([]);
    expect(env.PATH).toBe('/usr/bin:/bin');
  });

  it('parses JSON error from stderr (recorded agent_blocked)', async () => {
    const f = fakeHerdr(
      1,
      '',
      '{"error":{"code":"agent_blocked","message":"agent host-test is blocked and requires interactive input"},"id":"cli:agent:prompt"}',
    );
    const res = await herdrPrompt({ ...realBinaries(), herdr: f.scriptPath }, 'w4N:p7', 'Notes x');
    expect(res).toEqual({ ok: false, error: { code: 'agent_blocked', message: 'agent host-test is blocked and requires interactive input' } });
  });

  it('rejects flag-like paneId and leading-dash text before spawning anything', async () => {
    const f = fakeHerdr(0, '{}', '');
    const b = { ...realBinaries(), herdr: f.scriptPath };
    await expect(herdrPrompt(b, '--help', 'Notes')).rejects.toMatchObject({ code: 'zadanie_niepoprawne' });
    await expect(herdrPrompt(b, 'w1:p1', '-x')).rejects.toMatchObject({ code: 'wewnetrzny' });
    expect(() => readFileSync(f.recordPath)).toThrow();
  });

  it('missing herdr binary -> konfiguracja error', async () => {
    await expect(herdrAgent({ ...realBinaries(), herdr: join(base, 'no-herdr') }, 'w1:p1')).rejects.toMatchObject({ code: 'konfiguracja' });
  });
});

describe('hc (fake hc: argv and env, T208)', () => {
  function fakeHc(exitCode: number, stdout: string, stderr: string): { scriptPath: string; recordPath: string } {
    const dir = join(base, `hc-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir);
    const recordPath = join(dir, 'call.json');
    const scriptPath = join(dir, 'hc');
    writeFileSync(
      scriptPath,
      `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({argv: process.argv.slice(2), env: process.env}));\n` +
        `process.stdout.write(${JSON.stringify(stdout)}); process.stderr.write(${JSON.stringify(stderr)}); process.exit(${exitCode});\n`,
    );
    chmodSync(scriptPath, 0o755);
    return { scriptPath, recordPath };
  }

  it('hcList invokes `hc ls --json` and parses the response', async () => {
    const f = fakeHc(0, '{"terminals":[]}', '');
    const res = await hcList({ ...realBinaries(), hc: f.scriptPath });
    expect(res.ok).toBe(true);
    expect((JSON.parse(readFileSync(f.recordPath, 'utf8')) as { argv: string[] }).argv).toEqual(['ls', '--json']);
  });

  it('hc child processes do not inherit HC_* or GIT_* from host env', async () => {
    const f = fakeHc(0, '{}', '');
    process.env.HC_SESSION = 'foreign';
    process.env.HC_TERMINAL_ID = 't9';
    process.env.GIT_DIR = '/bad';
    try {
      await hcAgent({ ...realBinaries(), hc: f.scriptPath }, 't1');
    } finally {
      delete process.env.HC_SESSION;
      delete process.env.HC_TERMINAL_ID;
      delete process.env.GIT_DIR;
    }
    const env = (JSON.parse(readFileSync(f.recordPath, 'utf8')) as { env: Record<string, string> }).env;
    expect(Object.keys(env).filter(k => k.startsWith('HC_') || k === 'GIT_DIR')).toEqual([]);
    expect(env.PATH).toBe('/usr/bin:/bin');
  });

  it('hcAgent rejects addresses outside the hc pattern before spawning anything', async () => {
    const f = fakeHc(0, '{}', '');
    const b = { ...realBinaries(), hc: f.scriptPath };
    for (const address of ['w1:p1', '--help', '../t1', 't'.repeat(40), 'T1']) {
      await expect(hcAgent(b, address)).rejects.toMatchObject({ code: 'zadanie_niepoprawne' });
    }
    expect(() => readFileSync(f.recordPath)).toThrow();
  });

  it('hcScreen returns screen text from `hc read --lines 0`', async () => {
    const f = fakeHc(0, 'agent\nscreen\n', '');
    const res = await hcScreen({ ...realBinaries(), hc: f.scriptPath }, 't2');
    expect(res).toEqual({ ok: true, text: 'agent\nscreen\n' });
    expect((JSON.parse(readFileSync(f.recordPath, 'utf8')) as { argv: string[] }).argv).toEqual(['read', 't2', '--lines', '0']);
  });

  it('hcSend passes exact argv without --force and rejects leading-dash text', async () => {
    const f = fakeHc(0, '{"started":true}', '');
    const res = await hcSend({ ...realBinaries(), hc: f.scriptPath }, 't3', 'Notes: X --force');
    expect(res.ok).toBe(true);
    expect((JSON.parse(readFileSync(f.recordPath, 'utf8')) as { argv: string[] }).argv).toEqual(['send', 't3', 'Notes: X --force']);
    await expect(hcSend({ ...realBinaries(), hc: f.scriptPath }, 't3', '-force')).rejects.toMatchObject({ code: 'wewnetrzny' });
  });

  it('hc error: reads error.kind from stderr (recorded not_found, exit 3)', async () => {
    const f = fakeHc(3, '', '{"error":{"kind":"not_found","hint":"see `hc ls --all`","message":"no terminal \\"t99\\""}}');
    const res = await hcAgent({ ...realBinaries(), hc: f.scriptPath }, 't99');
    expect(res).toEqual({ ok: false, error: { code: 'not_found', message: 'no terminal "t99"' } });
  });

  it('non-JSON hc error on stderr -> exit code becomes error code', async () => {
    const f = fakeHc(10, '', 'plain text');
    const res = await hcList({ ...realBinaries(), hc: f.scriptPath });
    expect(res).toEqual({ ok: false, error: { code: 'exit_10', message: 'plain text' } });
  });

  it('missing herdr in config -> herdr_niedostepny without spawning anything (T261)', async () => {
    const { herdr: _herdr, ...withoutHerdr } = realBinaries();
    await expect(herdrListAgents(withoutHerdr)).rejects.toMatchObject({ code: 'herdr_niedostepny' });
  });

  it('missing hc in config -> herdr_niedostepny', async () => {
    await expect(hcList(realBinaries())).rejects.toMatchObject({ code: 'herdr_niedostepny' });
  });
});
