import { promises as fsp } from 'node:fs';
import type { Agent, AgentIdentity, AgentKind, AgentStatus, PromptResult } from '../shared/protocol';
import { HostError } from './errors';
import type { Binaries } from './config';
import { isInside } from './project';
import { assessScreen } from './dialogs';
import { hcAgent, hcList, hcScreen, hcSend, herdrAgent, herdrListAgents, herdrPrompt, herdrScreen, SCREEN_LINES } from './exec';

/**
 * Agents reported by `herdr agent list`.
 * Codex omits `agent_session`, and manually started agents may omit
 * `interactive_ready` even though prompts still reach them, so we do not filter on it.
 */

type RawAgent = {
  pane_id: string;
  terminal_id: string;
  agent: string;
  agent_status: string;
  cwd: string;
  foreground_cwd: string | null;
  name: string | null;
  terminal_title: string;
  agent_session: string | null;
};

const VALID_STATUSES: ReadonlySet<string> = new Set<AgentStatus>(['idle', 'working', 'blocked', 'done', 'unknown']);

function asRawAgent(a: unknown): RawAgent | null {
  if (typeof a !== 'object' || a === null) return null;
  const r = a as Record<string, unknown>;
  if (typeof r.pane_id !== 'string' || typeof r.terminal_id !== 'string' || typeof r.agent !== 'string' || typeof r.cwd !== 'string') {
    return null;
  }
  const session = (r.agent_session as { value?: unknown } | null | undefined)?.value;
  return {
    pane_id: r.pane_id,
    terminal_id: r.terminal_id,
    agent: r.agent,
    agent_status: typeof r.agent_status === 'string' ? r.agent_status : 'unknown',
    cwd: r.cwd,
    foreground_cwd: typeof r.foreground_cwd === 'string' ? r.foreground_cwd : null,
    name: typeof r.name === 'string' ? r.name : null,
    terminal_title: typeof r.terminal_title_stripped === 'string' ? r.terminal_title_stripped : typeof r.terminal_title === 'string' ? r.terminal_title : '',
    agent_session: typeof session === 'string' ? session : null,
  };
}

export function parseAgentList(json: unknown): RawAgent[] {
  const agents = (json as { result?: { agents?: unknown } } | null)?.result?.agents;
  if (!Array.isArray(agents)) throw new HostError('herdr_niedostepny', 'herdr agent list: unexpected response shape');
  return agents.map(asRawAgent).filter((a): a is RawAgent => a !== null);
}

export function parseAgent(json: unknown): RawAgent | null {
  return asRawAgent((json as { result?: { agent?: unknown } } | null)?.result?.agent);
}

/** Real working directory of the agent: foreground process cwd when available, otherwise pane cwd. */
async function agentDir(a: RawAgent): Promise<string | null> {
  try {
    return await fsp.realpath(a.foreground_cwd ?? a.cwd);
  } catch {
    return null;
  }
}

function classifyKind(raw: string): AgentKind {
  return raw === 'claude' || raw === 'codex' ? raw : 'inny';
}

function toContractAgent(a: RawAgent, dir: string): Agent {
  return {
    zrodlo: 'tui',
    paneId: a.pane_id,
    terminalId: a.terminal_id,
    sesjaAgenta: a.agent_session,
    program: null,
    nazwa: a.name,
    rodzaj: classifyKind(a.agent),
    rodzajSurowy: a.agent,
    status: (VALID_STATUSES.has(a.agent_status) ? a.agent_status : 'unknown') as AgentStatus,
    tytul: a.terminal_title,
    cwd: dir,
  };
}

/** Pure filter (no herdr invocation) — tested directly on recorded lists. */
export async function agentsInProject(rawAgents: RawAgent[], project: string): Promise<Agent[]> {
  const result: Agent[] = [];
  for (const a of rawAgents) {
    const dir = await agentDir(a);
    if (dir !== null && isInside(project, dir)) result.push(toContractAgent(a, dir));
  }
  return result;
}

// --- herdr-core (`hc`, agents in the Herdr app) ---

/**
 * Application names from `hc ls --json` / `status.app` (e.g. `claude-code`, `codex`),
 * NOT `argv[0]` basename (which is usually `zsh`). Unknown names are ignored (shells, other CLIs).
 */
const HC_APPS: Record<string, AgentKind> = { 'claude-code': 'claude', codex: 'codex' };

/** Compact `hc ls --json` entry. */
type HcEntry = { address: string; agent: string; cwd: string; name: string | null };

/** Full `hc get --json` record, narrowed to fields used by the parser. */
type HcRecord = {
  address: string;
  state: string;
  cwd: string;
  foreground: { cwd: string } | null;
  status: { state: string; app: string | null } | null;
  name: string | null;
};

/** `hc` returns `idle|working|done|blocked|error`; `error` and missing status map to `unknown`. */
const HC_STATES: Record<string, true> = { idle: true, working: true, blocked: true, done: true };

function asHcEntry(a: unknown): HcEntry | null {
  if (a === null || typeof a !== 'object') return null;
  if (!('address' in a) || !('agent' in a) || !('cwd' in a)) return null;
  const { address, agent, cwd } = a;
  if (typeof address !== 'string' || typeof agent !== 'string' || typeof cwd !== 'string') return null;
  const name = 'name' in a && typeof a.name === 'string' ? a.name : null;
  return { address, agent, cwd, name };
}

export function parseHcList(json: unknown): HcEntry[] {
  if (json === null || typeof json !== 'object' || !('terminals' in json)) {
    throw new HostError('herdr_niedostepny', 'hc ls: unexpected response shape');
  }
  const terminals: unknown = json.terminals;
  if (!Array.isArray(terminals)) throw new HostError('herdr_niedostepny', 'hc ls: unexpected response shape');
  return terminals.map(asHcEntry).filter((entry): entry is HcEntry => entry !== null);
}

export function parseHcRecord(json: unknown): HcRecord | null {
  if (
    json === null ||
    typeof json !== 'object' ||
    !('address' in json) ||
    typeof json.address !== 'string' ||
    !('state' in json) ||
    typeof json.state !== 'string' ||
    !('cwd' in json) ||
    typeof json.cwd !== 'string'
  ) {
    return null;
  }
  const foreground =
    'foreground' in json && json.foreground !== null && typeof json.foreground === 'object' && 'cwd' in json.foreground && typeof json.foreground.cwd === 'string'
      ? { cwd: json.foreground.cwd }
      : null;
  const status =
    'status' in json && json.status !== null && typeof json.status === 'object' && 'state' in json.status && typeof json.status.state === 'string'
      ? { state: json.status.state, app: 'app' in json.status && typeof json.status.app === 'string' ? json.status.app : null }
      : null;
  const name = 'name' in json && typeof json.name === 'string' ? json.name : null;
  return { address: json.address, state: json.state, cwd: json.cwd, foreground, status, name };
}

function mapHcStatus(status: HcRecord['status']): AgentStatus {
  return status !== null && HC_STATES[status.state] === true ? (status.state as AgentStatus) : 'unknown';
}

/** Real working directory of an hc terminal: foreground cwd if present, else initial cwd. */
async function hcDir(r: HcRecord): Promise<string | null> {
  try {
    return await fsp.realpath(r.foreground?.cwd ?? r.cwd);
  } catch {
    return null;
  }
}

/** Lists known `hc` agent terminals working inside `project`. */
export async function projectHcAgents(b: Binaries, project: string): Promise<Agent[]> {
  const res = await hcList(b);
  if (!res.ok) throw new HostError('herdr_niedostepny', `hc ls: ${res.error.code}`);
  const result: Agent[] = [];
  for (const entry of parseHcList(res.json)) {
    const kind = HC_APPS[entry.agent];
    if (kind === undefined) continue;
    const get = await hcAgent(b, entry.address);
    if (!get.ok) continue; // Terminal disappeared between ls and get.
    const record = parseHcRecord(get.json);
    if (record === null || record.state !== 'live') continue;
    const dir = await hcDir(record);
    if (dir === null || !isInside(project, dir)) continue;
    result.push({
      zrodlo: 'hc',
      paneId: record.address,
      terminalId: record.address,
      sesjaAgenta: null,
      program: entry.agent,
      nazwa: record.name,
      rodzaj: kind,
      rodzajSurowy: entry.agent,
      status: mapHcStatus(record.status),
      tytul: '',
      cwd: dir,
    });
  }
  return result;
}

/**
 * Verifies hc identity right before sending: terminal is still live, `status.app`
 * matches the expected program, and its working directory is inside `project`.
 */
async function matchesHcIdentity(expected: AgentIdentity, current: HcRecord, project: string): Promise<boolean> {
  if (current.address !== expected.paneId || current.state !== 'live') return false;
  if (expected.program === null || current.status === null || current.status.app !== expected.program) return false;
  const dir = await hcDir(current);
  return dir !== null && isInside(project, dir);
}

/** Same bottom-of-screen window as `herdr --source detection --lines 15` so dismissed dialogs above do not block sending. */
function tailLines(screen: string): string[] {
  return screen.replace(/\s+$/, '').split('\n').slice(-SCREEN_LINES);
}

/** Fail-closed prompt delivery via `hc`. */
async function sendPromptHc(b: Binaries, project: string, expected: AgentIdentity, text: string): Promise<DeliveryResult> {
  if (expected.program === null) return { prompt: 'agent_zmieniony', warnings: [] };
  const get = await hcAgent(b, expected.paneId);
  if (!get.ok) {
    if (get.error.code === 'not_found') return { prompt: 'agent_nie_istnieje', warnings: [] };
    throw new HostError('herdr_niedostepny', `hc get: ${get.error.code}`);
  }
  const current = parseHcRecord(get.json);
  if (current === null || !(await matchesHcIdentity(expected, current, project))) {
    return { prompt: 'agent_zmieniony', warnings: [] };
  }

  const state = mapHcStatus(current.status);
  if (state === 'unknown') return { prompt: 'blocked', warnings: ['stan_nieznany'] };
  if (state === 'blocked') return { prompt: 'blocked', warnings: [] };

  const screen = await hcScreen(b, expected.paneId);
  if (!screen.ok) return { prompt: 'blocked', warnings: ['odczyt_ekranu_nieudany'] };
  const assessment = assessScreen(HC_APPS[expected.program] ?? 'inny', tailLines(screen.text).join('\n'));
  if (!assessment.ready) return { prompt: 'blocked', warnings: [assessment.reason] };

  const sent = await hcSend(b, expected.paneId, text);
  if (sent.ok) return { prompt: 'przyjety', warnings: [] };
  if (sent.error.code === 'not_found') return { prompt: 'agent_nie_istnieje', warnings: [] };
  return { prompt: 'blocked', warnings: [] };
}

export async function projectAgents(b: Binaries, project: string): Promise<AgentSources> {
  // Failure of one source does not block the other; throw only when every configured source fails.
  // An unconfigured source is not a failure: without Herdr the list is simply empty.
  const warnings: string[] = [];
  const parts: Agent[][] = [];
  if (b.herdr !== undefined) {
    try {
      const res = await herdrListAgents(b);
      if (!res.ok) throw new HostError('herdr_niedostepny', `herdr agent list: ${res.error.code}`);
      parts.push(await agentsInProject(parseAgentList(res.json), project));
    } catch {
      warnings.push('herdr_niedostepny');
    }
  }
  if (b.hc !== undefined) {
    try {
      parts.push(await projectHcAgents(b, project));
    } catch {
      warnings.push('hc_niedostepny');
    }
  }
  if (parts.length === 0 && warnings.length > 0) {
    throw new HostError('herdr_niedostepny', 'no agent source responded (herdr, hc)');
  }
  return { agents: parts.flat(), warnings };
}

/** Verifies TUI identity: pane + terminal + agent session (including null === null) and cwd inside project. */
export async function matchesIdentity(expected: AgentIdentity, current: RawAgent, project: string): Promise<boolean> {
  if (current.pane_id !== expected.paneId || current.terminal_id !== expected.terminalId) return false;
  if (current.agent_session !== expected.sesjaAgenta) return false;
  const dir = await agentDir(current);
  return dir !== null && isInside(project, dir);
}

export type DeliveryResult = { prompt: PromptResult; warnings: string[] };

export type AgentSources = {
  agents: Agent[];
  /** Sources that failed to answer during this call: `herdr_niedostepny`, `hc_niedostepny`. */
  warnings: string[];
};

/** Dispatches fail-closed prompt delivery to legacy TUI (`herdr`) or Herdr app (`hc`). */
export async function sendPrompt(b: Binaries, project: string, expected: AgentIdentity, text: string): Promise<DeliveryResult> {
  return expected.zrodlo === 'hc' ? sendPromptHc(b, project, expected, text) : sendPromptTui(b, project, expected, text);
}

/**
 * Revalidates identity and screen state right before sending a prompt via `herdr`.
 * Fail-closed: only sends when status is known, the screen was read, no dialog
 * is shown, and the bottom of the screen matches a normal Claude/Codex input box.
 */
async function sendPromptTui(b: Binaries, project: string, expected: AgentIdentity, text: string): Promise<DeliveryResult> {
  const get = await herdrAgent(b, expected.paneId);
  if (!get.ok) {
    if (get.error.code === 'agent_not_found') return { prompt: 'agent_nie_istnieje', warnings: [] };
    throw new HostError('herdr_niedostepny', `herdr agent get: ${get.error.code}`);
  }
  const current = parseAgent(get.json);
  if (current === null) return { prompt: 'agent_nie_istnieje', warnings: [] };
  if (!(await matchesIdentity(expected, current, project))) return { prompt: 'agent_zmieniony', warnings: [] };

  if (!VALID_STATUSES.has(current.agent_status) || current.agent_status === 'unknown') {
    return { prompt: 'blocked', warnings: ['stan_nieznany'] };
  }

  const screen = await herdrScreen(b, expected.paneId);
  if (!screen.ok) return { prompt: 'blocked', warnings: ['odczyt_ekranu_nieudany'] };
  const assessment = assessScreen(current.agent, screen.text);
  if (!assessment.ready) return { prompt: 'blocked', warnings: [assessment.reason] };
  // Screen inspection adds a reason when blocked, but a normal screen never overrides `blocked` from herdr.
  if (current.agent_status === 'blocked') return { prompt: 'blocked', warnings: [] };

  const sent = await herdrPrompt(b, expected.paneId, text);
  if (sent.ok) return { prompt: 'przyjety', warnings: [] };
  switch (sent.error.code) {
    case 'agent_blocked':
      return { prompt: 'blocked', warnings: [] };
    case 'agent_not_found':
      return { prompt: 'agent_nie_istnieje', warnings: [] };
    default:
      return { prompt: 'blad', warnings: [] };
  }
}
