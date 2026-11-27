import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  agentsInProject,
  matchesIdentity,
  parseAgentList,
  parseHcList,
  parseHcRecord,
  projectAgents,
  projectHcAgents,
  sendPrompt,
} from '../../src/host/agents';
import { realBinaries, tempDir } from './helpers';

/** Recorded from a real `herdr agent list` / `get` (herdr 0.9.3), 2026-10-09. */
const LIST_FIXTURE = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/herdr-agent-list-2026-10-09.json'), 'utf8')) as {
  result: { agents: Record<string, unknown>[] };
};
const GET_FIXTURE = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/herdr-agent-get-2026-10-09.json'), 'utf8')) as {
  result: { agent: Record<string, unknown> };
};

/** Recorded from a real herdr-core (`hc ls/get --json`), 2026-11-05, anonymized. */
const HC_LS = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/hc-ls-2026-11-05.json'), 'utf8')) as {
  terminals: Record<string, unknown>[];
};
const HC_GET = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/hc-get-2026-11-05.json'), 'utf8')) as {
  'claude-done': Record<string, unknown>;
  'claude-idle': Record<string, unknown>;
  powloka: Record<string, unknown>;
};

const base = tempDir();
const project = join(base, 'proj');
mkdirSync(join(project, 'apps', 'web'), { recursive: true });
mkdirSync(join(base, 'proj-2'));

const claude = LIST_FIXTURE.result.agents.find(a => a.agent === 'claude')!;
const codex = LIST_FIXTURE.result.agents.find(a => a.agent === 'codex')!;

function withAgent(baseAgent: Record<string, unknown>, overrides: Record<string, unknown>): Record<string, unknown> {
  return { ...baseAgent, ...overrides };
}

describe('parseAgentList (recorded list)', () => {
  it('parses all agents; Codex has no session, Claude has one', () => {
    const raw = parseAgentList(LIST_FIXTURE);
    expect(raw).toHaveLength(LIST_FIXTURE.result.agents.length);
    expect(raw.filter(a => a.agent === 'codex').every(a => a.agent_session === null)).toBe(true);
    expect(raw.filter(a => a.agent === 'claude').every(a => typeof a.agent_session === 'string')).toBe(true);
  });

  it('rejects a response without result.agents', () => {
    expect(() => parseAgentList({ result: {} })).toThrow(expect.objectContaining({ code: 'herdr_niedostepny' }));
  });
});

describe('agentsInProject', () => {
  it('keeps agents whose working directory is inside the project after realpath and segment-boundary checks', async () => {
    // `/var/...` symlinks to `/private/var/...` on macOS — realpath must normalize it.
    const viaSymlink = join(project, 'apps', 'web').replace(/^\/private\/var\//, '/var/');
    const raw = parseAgentList({
      result: {
        agents: [
          withAgent(claude, { pane_id: 'w1:p1', cwd: project, foreground_cwd: project }),
          withAgent(codex, { pane_id: 'w1:p2', cwd: viaSymlink, foreground_cwd: viaSymlink }),
          withAgent(claude, { pane_id: 'w1:p3', cwd: join(base, 'proj-2'), foreground_cwd: join(base, 'proj-2') }),
          // Pane is in the project, but the foreground process moved elsewhere (H5).
          withAgent(claude, { pane_id: 'w1:p4', cwd: project, foreground_cwd: join(base, 'proj-2') }),
          withAgent(claude, { pane_id: 'w1:p5', cwd: join(base, 'missing'), foreground_cwd: join(base, 'missing') }),
          withAgent(claude, { pane_id: 'w1:p6', agent: 'gemini', agent_status: 'weird', cwd: project, foreground_cwd: null }),
        ],
      },
    });
    const result = await agentsInProject(raw, project);
    expect(result.map(a => a.paneId)).toEqual(['w1:p1', 'w1:p2', 'w1:p6']);
    expect(result[1]).toMatchObject({ rodzaj: 'codex', sesjaAgenta: null, cwd: join(project, 'apps', 'web') });
    expect(result[2]).toMatchObject({ rodzaj: 'inny', rodzajSurowy: 'gemini', status: 'unknown' });
  });
});

describe('matchesIdentity (H5)', () => {
  const raw = parseAgentList({ result: { agents: [withAgent(claude, { cwd: project, foreground_cwd: project })] } })[0]!;
  const identity = {
    zrodlo: 'tui' as const,
    program: null,
    paneId: raw.pane_id,
    terminalId: raw.terminal_id,
    sesjaAgenta: raw.agent_session,
  };

  it('matches when pane, terminal, session, and directory align', async () => {
    expect(await matchesIdentity(identity, raw, project)).toBe(true);
  });

  it.each([
    ['different terminal in the same pane', { terminalId: 'term_other' }],
    ['different agent session', { sesjaAgenta: 'other' }],
    ['expected no session (Codex), but session is present', { sesjaAgenta: null }],
  ])('does not match: %s', async (_desc, override) => {
    expect(await matchesIdentity({ ...identity, ...override }, raw, project)).toBe(false);
  });

  it('does not match when the agent moved to another directory', async () => {
    expect(await matchesIdentity(identity, { ...raw, foreground_cwd: join(base, 'proj-2') }, project)).toBe(false);
  });
});

/**
 * Fake herdr: replays recorded 2026-10-09 responses and logs every command it
 * receives. Tests only our status-code mapping and get -> read -> prompt order.
 */
const NORMAL_SCREEN = readFileSync(join(import.meta.dirname, 'fixtures/screens/claude-no-dialog.txt'), 'utf8');
const screenFixture = (file: string) => readFileSync(join(import.meta.dirname, 'fixtures/screens', file), 'utf8');

function fakeHerdr(input: { get: [number, string, string]; prompt: [number, string, string]; read?: [number, string, string] }) {
  const responses = { read: [0, NORMAL_SCREEN, ''] as [number, string, string], ...input };
  const dir = join(base, `herdr-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir);
  const logFile = join(dir, 'calls.txt');
  const scriptPath = join(dir, 'herdr');
  writeFileSync(
    scriptPath,
    `#!${process.execPath}\nconst fs=require('fs');const o=${JSON.stringify(responses)};const k=process.argv[3];` +
      `fs.appendFileSync(${JSON.stringify(logFile)}, k+'\\n');const [code,out,err]=o[k];process.stdout.write(out);process.stderr.write(err);process.exit(code);\n`,
  );
  chmodSync(scriptPath, 0o755);
  return {
    b: { ...realBinaries(), herdr: scriptPath },
    calls: () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n') : []),
  };
}

describe('sendPrompt (fake herdr replaying recorded 2026-10-09 responses)', () => {
  const agentGet: Record<string, unknown> = { ...GET_FIXTURE.result.agent, cwd: project, foreground_cwd: project };
  const getOk: [number, string, string] = [0, JSON.stringify({ id: 'cli:agent:get', result: { agent: agentGet } }), ''];
  const promptOk: [number, string, string] = [0, '{"id":"cli:agent:prompt","result":{"type":"agent_prompted"}}', ''];
  const identity = {
    zrodlo: 'tui' as const,
    program: null,
    paneId: agentGet.pane_id as string,
    terminalId: agentGet.terminal_id as string,
    sesjaAgenta: (agentGet.agent_session as { value: string }).value,
  };

  const expectNoPrompt = (h: { calls: () => string[] }) => expect(h.calls()).not.toContain('prompt');
  const getWithStatus = (status: string): [number, string, string] => [0, JSON.stringify({ result: { agent: { ...agentGet, agent_status: status } } }), ''];

  it('normal Codex in a narrow pane accepts a prompt after screen inspection', async () => {
    const get: [number, string, string] = [0, JSON.stringify({ result: { agent: { ...agentGet, agent: 'codex', agent_status: 'idle', agent_session: null } } }), ''];
    const h = fakeHerdr({ get, prompt: promptOk, read: [0, screenFixture('codex-no-dialog-narrow.txt'), ''] });
    expect(await sendPrompt(h.b, project, { ...identity, sesjaAgenta: null }, 'Notes x')).toEqual({ prompt: 'przyjety', warnings: [] });
    expect(h.calls()).toEqual(['get', 'read', 'prompt']);
  });

  it('matching agent and normal screen -> przyjety; order get -> read -> prompt', async () => {
    const h = fakeHerdr({ get: getOk, prompt: promptOk });
    expect(await sendPrompt(h.b, project, identity, 'Notes x')).toEqual({ prompt: 'przyjety', warnings: [] });
    expect(h.calls()).toEqual(['get', 'read', 'prompt']);
  });

  it('changed terminal -> agent_zmieniony and prompt is NOT sent', async () => {
    const h = fakeHerdr({ get: getOk, prompt: promptOk });
    expect(await sendPrompt(h.b, project, { ...identity, terminalId: 'term_old' }, 'Notes x')).toEqual({ prompt: 'agent_zmieniony', warnings: [] });
    expect(h.calls()).toEqual(['get']);
  });

  it.each([
    'claude-plan-accept-auto.txt',
    'claude-plan-accept.txt',
    'claude-trust-folder.txt',
    'codex-trust-folder.txt',
    'codex-weekly-limit.txt',
  ])('F1: recorded dialog %s with status `done` -> blocked + dialog_wykryty, prompt NOT sent', async file => {
    const h = fakeHerdr({ get: getWithStatus('done'), prompt: promptOk, read: [0, screenFixture(file), ''] });
    expect(await sendPrompt(h.b, project, identity, 'Notes x')).toEqual({ prompt: 'blocked', warnings: ['dialog_wykryty'] });
    expectNoPrompt(h);
  });

  it('fail-closed: screen without normal input box (unknown state) -> blocked + ekran_nierozpoznany', async () => {
    const h = fakeHerdr({ get: getOk, prompt: promptOk, read: [0, 'something unrecognized\n  1. Yes\n  2. No\n', ''] });
    expect(await sendPrompt(h.b, project, identity, 'Notes x')).toEqual({ prompt: 'blocked', warnings: ['ekran_nierozpoznany'] });
    expectNoPrompt(h);
  });

  it('fail-closed: screen read error -> blocked + odczyt_ekranu_nieudany, prompt NOT sent', async () => {
    const h = fakeHerdr({ get: getOk, prompt: promptOk, read: [1, '', '{"error":{"code":"server_unavailable","message":"x"}}'] });
    expect(await sendPrompt(h.b, project, identity, 'Notes x')).toEqual({ prompt: 'blocked', warnings: ['odczyt_ekranu_nieudany'] });
    expectNoPrompt(h);
  });

  it('fail-closed: unknown status -> blocked + stan_nieznany without reading screen or sending prompt', async () => {
    const h = fakeHerdr({ get: getWithStatus('unknown'), prompt: promptOk });
    expect(await sendPrompt(h.b, project, identity, 'Notes x')).toEqual({ prompt: 'blocked', warnings: ['stan_nieznany'] });
    expect(h.calls()).toEqual(['get']);
  });

  it('Codex trust dialog preserves dialog_wykryty reason even when status is blocked', async () => {
    const h = fakeHerdr({
      get: getWithStatus('blocked'),
      prompt: promptOk,
      read: [0, screenFixture('codex-trust-folder.txt'), ''],
    });
    expect(await sendPrompt(h.b, project, identity, 'Notes x')).toEqual({ prompt: 'blocked', warnings: ['dialog_wykryty'] });
    expect(h.calls()).toEqual(['get', 'read']);
  });

  it('blocked status from herdr -> blocked without sending prompt', async () => {
    const h = fakeHerdr({ get: getWithStatus('blocked'), prompt: promptOk });
    expect(await sendPrompt(h.b, project, identity, 'Notes x')).toEqual({ prompt: 'blocked', warnings: [] });
    expectNoPrompt(h);
  });

  it('recorded agent_blocked from prompt (race after screen read) -> blocked', async () => {
    const h = fakeHerdr({
      get: getOk,
      prompt: [1, '', '{"error":{"code":"agent_blocked","message":"agent host-test is blocked and requires interactive input"},"id":"cli:agent:prompt"}'],
    });
    expect(await sendPrompt(h.b, project, identity, 'Notes x')).toEqual({ prompt: 'blocked', warnings: [] });
  });

  it('recorded agent_not_found from get -> agent_nie_istnieje without prompt', async () => {
    const h = fakeHerdr({
      get: [1, '', '{"error":{"code":"agent_not_found","message":"agent target w9Z:p99 not found"},"id":"cli:agent:get"}'],
      prompt: promptOk,
    });
    expect(await sendPrompt(h.b, project, identity, 'Notes x')).toEqual({ prompt: 'agent_nie_istnieje', warnings: [] });
    expect(h.calls()).toEqual(['get']);
  });

  it('unknown herdr error on get -> herdr_niedostepny', async () => {
    const h = fakeHerdr({ get: [1, '', '{"error":{"code":"server_unavailable","message":"x"}}'], prompt: promptOk });
    await expect(sendPrompt(h.b, project, identity, 'Notes x')).rejects.toMatchObject({ code: 'herdr_niedostepny' });
  });
});

// --- herdr-core (`hc`, T208; recorded from real herdr-core 2026-11-05) ---

/**
 * Fake hc: similar to fakeHerdr, keyed by subcommand (argv[2]), with `get`
 * accepting either a single tuple or an address -> tuple map. The log records
 * full argv so tests verify `--force` is never passed. Recorded paths are
 * substituted with real temp directories because `hcDir` calls `realpath`.
 */
function fakeHc(input: {
  ls?: [number, string, string];
  get: [number, string, string] | Record<string, [number, string, string]>;
  read?: [number, string, string];
  send?: [number, string, string];
}) {
  const responses = {
    read: [0, NORMAL_SCREEN, ''] as [number, string, string],
    send: [0, '{"started":true}', ''] as [number, string, string],
    ...input,
  };
  const dir = join(base, `hc-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir);
  const logFile = join(dir, 'calls.txt');
  const scriptPath = join(dir, 'hc');
  writeFileSync(
    scriptPath,
    `#!${process.execPath}\nconst fs=require('fs');const o=${JSON.stringify(responses)};const k=process.argv[2];` +
      `let r=o[k]; if (k==='get' && !Array.isArray(r)) r=r[process.argv[3]]; if (!r) r=[1,'','{"error":{"kind":"not_found","message":"no stub"}}'];` +
      `fs.appendFileSync(${JSON.stringify(logFile)}, process.argv.slice(2).join(' ')+'\\n');const [code,out,err]=r;process.stdout.write(out);process.stderr.write(err);process.exit(code);\n`,
  );
  chmodSync(scriptPath, 0o755);
  return {
    b: { ...realBinaries(), hc: scriptPath },
    calls: () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n') : []),
  };
}

describe('parseHcList and parseHcRecord (recorded real core 2026-11-05)', () => {
  it('reads compact ls entries with app names', () => {
    const list = parseHcList(HC_LS);
    expect(list).toHaveLength(5);
    expect(list[0]).toEqual({ address: 'tc1', agent: 'claude-code', cwd: '/home', name: null });
    expect(list.map(e => e.agent)).toEqual(['claude-code', 'claude-code', 'zsh', 'grok-build', 'omp']);
  });

  it('rejects responses without terminals and drops entries missing address/agent', () => {
    expect(() => parseHcList({})).toThrow(expect.objectContaining({ code: 'herdr_niedostepny' }));
    expect(() => parseHcList({ terminals: 'not-an-array' })).toThrow(expect.objectContaining({ code: 'herdr_niedostepny' }));
    expect(parseHcList({ terminals: [{}, { address: 't9', agent: 'claude-code', cwd: '/x' }, null] })).toEqual([
      { address: 't9', agent: 'claude-code', cwd: '/x', name: null },
    ]);
  });

  it('reads agent record with status.app; incomplete record -> null', () => {
    expect(parseHcRecord(HC_GET['claude-done'])).toMatchObject({ address: 'tc1', state: 'live', status: { state: 'done', app: 'claude-code' } });
    expect(parseHcRecord(HC_GET.powloka)).toMatchObject({ status: null, foreground: { cwd: '/repo' } });
    expect(parseHcRecord({ address: 'tc1' })).toBeNull();
  });
});

describe('projectHcAgents (fake hc, recorded captures)', () => {
  const lsOk: [number, string, string] = [0, JSON.stringify(HC_LS), ''];
  const claudeDone = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    ...HC_GET['claude-done'],
    foreground: { cwd: project },
    ...overrides,
  });
  const getMap = (overrides: Record<string, unknown> = {}): Record<string, [number, string, string]> => ({
    tc1: [0, JSON.stringify(claudeDone(overrides)), ''],
    tc2: [0, JSON.stringify({ ...HC_GET['claude-idle'], foreground: { cwd: project }, ...overrides }), ''],
    ts1: [0, JSON.stringify({ ...HC_GET.powloka, foreground: { cwd: project }, ...overrides }), ''],
  });

  it('keeps only known apps in the project; zsh/grok-build/omp are skipped without calling get', async () => {
    const h = fakeHc({ ls: lsOk, get: getMap() });
    const result = await projectHcAgents(h.b, project);
    expect(result.map(a => a.paneId).sort()).toEqual(['tc1', 'tc2']);
    expect(result[0]).toMatchObject({
      zrodlo: 'hc',
      program: 'claude-code',
      rodzaj: 'claude',
      rodzajSurowy: 'claude-code',
      status: 'done',
      cwd: project,
      sesjaAgenta: null,
    });
    expect(h.calls()).toEqual(['ls --json', 'get tc1 --json', 'get tc2 --json']);
  });

  it('error status and missing status map to unknown', async () => {
    const h = fakeHc({ ls: lsOk, get: getMap({ status: { state: 'error', app: 'claude-code' } }) });
    expect((await projectHcAgents(h.b, project)).every(a => a.status === 'unknown')).toBe(true);
    const h2 = fakeHc({ ls: lsOk, get: getMap({ status: null }) });
    expect((await projectHcAgents(h2.b, project)).every(a => a.status === 'unknown')).toBe(true);
  });

  it('finished terminals and agents outside the project are excluded', async () => {
    const h = fakeHc({ ls: lsOk, get: getMap({ state: 'finished', exit_code: 0 }) });
    expect(await projectHcAgents(h.b, project)).toEqual([]);
    const h2 = fakeHc({ ls: lsOk, get: getMap({ foreground: { cwd: join(base, 'proj-2') } }) });
    expect(await projectHcAgents(h2.b, project)).toEqual([]);
  });
});

describe('projectAgents: merging sources (T208)', () => {
  const tuiListInProject: [number, string, string] = [0, JSON.stringify({ result: { agents: [withAgent(claude, { cwd: project, foreground_cwd: project })] } }), ''];

  function fakeListBinary(tag: string, response: string, exitCode = 0, stderr = ''): string {
    const dir = join(base, `herdr-${tag}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir);
    const scriptPath = join(dir, 'herdr');
    writeFileSync(
      scriptPath,
      `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(exitCode === 0 ? response : '')});process.stderr.write(${JSON.stringify(exitCode === 0 ? '' : stderr)});process.exit(${exitCode});\n`,
    );
    chmodSync(scriptPath, 0o755);
    return scriptPath;
  }

  it('herdr fails -> returns hc agents with herdr_niedostepny warning', async () => {
    const emptyHc = fakeListBinary('hc-empty', '{"terminals":[]}');
    const result = await projectAgents({ ...realBinaries('/usr/bin/false'), hc: emptyHc }, project);
    expect(result.warnings).toEqual(['herdr_niedostepny']);
    expect(result.agents).toEqual([]);
  });

  it('hc absent from config -> returns TUI agents with no warnings', async () => {
    const herdr = fakeListBinary('list', tuiListInProject[1]);
    const result = await projectAgents({ ...realBinaries(), herdr }, project);
    expect(result.agents).toHaveLength(1);
    expect(result.agents[0]).toMatchObject({ zrodlo: 'tui' });
    expect(result.warnings).toEqual([]);
  });

  it('hc ls fails -> returns TUI agents with hc_niedostepny warning', async () => {
    const herdr = fakeListBinary('list2', tuiListInProject[1]);
    const failingHc = fakeListBinary('hc-fail', '', 1, '{"error":{"kind":"conn_refused","message":"x"}}');
    const result = await projectAgents({ ...realBinaries(), herdr, hc: failingHc }, project);
    expect(result.agents).toHaveLength(1);
    expect(result.warnings).toEqual(['hc_niedostepny']);
  });

  it('neither herdr nor hc configured -> empty list with no warnings (T261)', async () => {
    const { herdr: _herdr, ...withoutHerdr } = realBinaries();
    await expect(projectAgents(withoutHerdr, project)).resolves.toEqual({ agents: [], warnings: [] });
  });

  it('only hc configured without herdr -> returns hc list with no herdr warning (T261)', async () => {
    const emptyHc = fakeListBinary('hc-only', '{"terminals":[]}');
    const { herdr: _herdr, ...withoutHerdr } = realBinaries();
    await expect(projectAgents({ ...withoutHerdr, hc: emptyHc }, project)).resolves.toEqual({ agents: [], warnings: [] });
  });

  it('both configured sources fail -> throws herdr_niedostepny', async () => {
    const b = realBinaries('/usr/bin/false');
    await expect(projectAgents(b, project)).rejects.toMatchObject({ code: 'herdr_niedostepny' });
  });
});

describe('sendPrompt: hc path (T208, without --force)', () => {
  // program = app name from `hc ls`/`status.app`, not basename of argv[0].
  const hcIdentity = { zrodlo: 'hc' as const, program: 'claude-code', paneId: 'tc1', terminalId: 'tc1', sesjaAgenta: null };
  const lsOk: [number, string, string] = [0, JSON.stringify(HC_LS), ''];
  const getWith = (overrides: Record<string, unknown> = {}): [number, string, string] => [
    0,
    JSON.stringify({ ...HC_GET['claude-done'], foreground: { cwd: project }, ...overrides }),
    '',
  ];
  const sendOk: [number, string, string] = [0, '{"started":true,"status":"idle","turn":0}', ''];
  const expectNoSend = (h: { calls: () => string[] }) => expect(h.calls().some(a => a.startsWith('send'))).toBe(false);

  it('normal screen -> przyjety; order get -> read -> send without --force', async () => {
    const h = fakeHc({ ls: lsOk, get: getWith(), send: sendOk });
    expect(await sendPrompt(h.b, project, hcIdentity, 'Notes: X')).toEqual({ prompt: 'przyjety', warnings: [] });
    expect(h.calls()).toEqual(['get tc1 --json', 'read tc1 --lines 0', 'send tc1 Notes: X']);
  });

  it('program with no status report -> cannot confirm identity: agent_zmieniony', async () => {
    const h = fakeHc({ ls: lsOk, get: getWith({ status: null }), send: sendOk });
    expect(await sendPrompt(h.b, project, hcIdentity, 'Notes: X')).toEqual({ prompt: 'agent_zmieniony', warnings: [] });
    expect(h.calls()).toEqual(['get tc1 --json']);
  });

  it('different app under the same address (status.app=omp) -> agent_zmieniony, no send', async () => {
    const h = fakeHc({ ls: lsOk, get: getWith({ status: { state: 'idle', app: 'omp' } }), send: sendOk });
    expect(await sendPrompt(h.b, project, hcIdentity, 'Notes: X')).toEqual({ prompt: 'agent_zmieniony', warnings: [] });
    expectNoSend(h);
  });

  it('error status -> unknown -> blocked + stan_nieznany, no read or send', async () => {
    const h = fakeHc({ ls: lsOk, get: getWith({ status: { state: 'error', app: 'claude-code' } }), send: sendOk });
    expect(await sendPrompt(h.b, project, hcIdentity, 'Notes: X')).toEqual({ prompt: 'blocked', warnings: ['stan_nieznany'] });
    expect(h.calls()).toEqual(['get tc1 --json']);
  });

  it('blocked status -> blocked without read or send', async () => {
    const h = fakeHc({ ls: lsOk, get: getWith({ status: { state: 'blocked', app: 'claude-code' } }), send: sendOk });
    expect(await sendPrompt(h.b, project, hcIdentity, 'Notes: X')).toEqual({ prompt: 'blocked', warnings: [] });
    expect(h.calls()).toEqual(['get tc1 --json']);
  });

  it.each(['claude-plan-accept-auto.txt', 'codex-trust-folder.txt'])('recorded dialog %s on screen -> blocked + dialog_wykryty', async file => {
    const h = fakeHc({ ls: lsOk, get: getWith(), read: [0, screenFixture(file), ''], send: sendOk });
    expect(await sendPrompt(h.b, project, hcIdentity, 'Notes: X')).toEqual({ prompt: 'blocked', warnings: ['dialog_wykryty'] });
    expectNoSend(h);
  });

  it('screen without input box -> blocked + ekran_nierozpoznany', async () => {
    const h = fakeHc({ ls: lsOk, get: getWith(), read: [0, 'something unrecognized\n  1. Yes\n  2. No\n', ''], send: sendOk });
    expect(await sendPrompt(h.b, project, hcIdentity, 'Notes: X')).toEqual({ prompt: 'blocked', warnings: ['ekran_nierozpoznany'] });
    expectNoSend(h);
  });

  it('send rejected (status_mismatch, exit 10) -> blocked', async () => {
    const h = fakeHc({
      ls: lsOk,
      get: getWith(),
      send: [10, '', '{"error":{"kind":"status_mismatch","hint":"nothing was typed","message":"tc1 is silent, not working"}}'],
    });
    expect(await sendPrompt(h.b, project, hcIdentity, 'Notes: X')).toEqual({ prompt: 'blocked', warnings: [] });
  });

  it('not_found from get (exit 3, error.kind) -> agent_nie_istnieje', async () => {
    const h = fakeHc({
      ls: lsOk,
      get: [3, '', '{"error":{"kind":"not_found","hint":"see `hc ls --all`","message":"no terminal \\"tc1\\""}}'],
      send: sendOk,
    });
    expect(await sendPrompt(h.b, project, hcIdentity, 'Notes: X')).toEqual({ prompt: 'agent_nie_istnieje', warnings: [] });
    expect(h.calls()).toEqual(['get tc1 --json']);
  });

  it('agent moved to another directory -> agent_zmieniony', async () => {
    const h = fakeHc({ ls: lsOk, get: getWith({ foreground: { cwd: join(base, 'proj-2') } }), send: sendOk });
    expect(await sendPrompt(h.b, project, hcIdentity, 'Notes: X')).toEqual({ prompt: 'agent_zmieniony', warnings: [] });
  });

  it('finished terminal -> agent_zmieniony', async () => {
    const h = fakeHc({ ls: lsOk, get: getWith({ state: 'finished', exit_code: 0 }), send: sendOk });
    expect(await sendPrompt(h.b, project, hcIdentity, 'Notes: X')).toEqual({ prompt: 'agent_zmieniony', warnings: [] });
  });

  it('TUI pane address (w1:p1) fails hc address validation', async () => {
    const h = fakeHc({ ls: lsOk, get: getWith(), send: sendOk });
    await expect(sendPrompt(h.b, project, { ...hcIdentity, paneId: 'w1:p1', terminalId: 'w1:p1' }, 'Notes: X')).rejects.toMatchObject({
      code: 'zadanie_niepoprawne',
    });
  });

  it('hc identity without program -> agent_zmieniony without invoking hc', async () => {
    const h = fakeHc({ ls: lsOk, get: getWith(), send: sendOk });
    expect(await sendPrompt(h.b, project, { ...hcIdentity, program: null }, 'Notes: X')).toEqual({ prompt: 'agent_zmieniony', warnings: [] });
    expect(h.calls()).toEqual([]);
  });
});
