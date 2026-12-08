import { readPresence, readStatus, StatusError, writeStatus } from './status';
import {
  agentMessage,
  commonVersion,
  messageRange,
  PROTOCOL_RANGE,
  PROTOCOL_VERSION,
  type AgentIdentity,
  type HostResponse,
  type PromptResult,
  type ProtocolRange,
} from '../shared/protocol';
import { projectAgents, sendPrompt } from './agents';
import { HostError } from './errors';
import { registeredAgents } from './installed-agents';
import type { Config } from './config';
import { chooseFolder, mapOrigin, projectForOrigin, projectForStatus, resolveOrigin } from './project';
import { existingBundlePath, saveBundle, verifyBundle, verifyBundleId } from './storage';

export const HOST_VERSION = '0.2.1';
/** Build input hash injected by `scripts/build-local.mjs` — ping returns it so the extension can compare builds. */
declare const BUILD_HASH: string;

export type HostContext = { dir: string; config: Config };

/** Response payload without the envelope — `handleRequest` attaches envelope fields and ping `zakres`. */
type Payload = HostResponse extends infer R ? (R extends unknown ? Omit<R, 'wersja' | 'idZadania' | 'zakres'> : never) : never;

const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function parseIdentity(raw: unknown): AgentIdentity {
  const t = raw as Record<string, unknown> | null;
  if (
    typeof t !== 'object' ||
    t === null ||
    typeof t.paneId !== 'string' ||
    typeof t.terminalId !== 'string' ||
    !(typeof t.sesjaAgenta === 'string' || t.sesjaAgenta === null)
  ) {
    throw new HostError('zadanie_niepoprawne', 'agent: paneId, terminalId, sesjaAgenta required');
  }
  // Identities stored before hc support omit `zrodlo` — treat them as legacy TUI.
  const zrodlo = t.zrodlo === 'hc' ? 'hc' : 'tui';
  const program = typeof t.program === 'string' && t.program.length > 0 ? t.program : null;
  return { zrodlo, paneId: t.paneId, terminalId: t.terminalId, sesjaAgenta: t.sesjaAgenta, program };
}

async function dispatch(ctx: HostContext, req: Record<string, unknown>): Promise<Payload> {
  const bins = ctx.config.binarki;
  switch (req.typ) {
    case 'ping': {
      const agents = await registeredAgents(ctx.dir);
      return {
        ok: true,
        typ: 'ping',
        wersjaHosta: HOST_VERSION,
        hash: BUILD_HASH,
        hc: bins.hc !== undefined,
        ...(agents !== null ? { agenci: agents } : {}),
      };
    }

    case 'resolve':
      return { ok: true, typ: 'resolve', ...(await resolveOrigin(bins, ctx.dir, req.origin)) };

    case 'mapuj':
      return { ok: true, typ: 'mapuj', projekt: await mapOrigin(bins, ctx.dir, req.origin, req.projekt) };

    case 'agents': {
      const project = await projectForOrigin(bins, ctx.dir, req.origin);
      const sources = await projectAgents(bins, project);
      return { ok: true, typ: 'agents', projekt: project, agenci: sources.agents, ostrzezenia: sources.warnings };
    }

    case 'deliver': {
      // Validate everything possible before touching the filesystem or herdr.
      const bundle = verifyBundle(req);
      // Without `agent`, only save to disk so an MCP agent can pick it up. If present, validate strictly.
      const agent = req.agent === undefined ? null : parseIdentity(req.agent);
      const project = await projectForOrigin(bins, ctx.dir, req.origin);
      const saved = await saveBundle(bins, project, bundle);
      const warnings = [...saved.warnings];
      let prompt: PromptResult = 'pominiety';
      if (saved.bundle === 'zapisana' && agent !== null) {
        // The bundle is already on disk — a herdr error must not turn the whole delivery into a failure.
        try {
          const delivery = await sendPrompt(bins, project, agent, agentMessage(saved.absoluteMdPath));
          prompt = delivery.prompt;
          warnings.push(...delivery.warnings);
        } catch (e) {
          prompt = 'blad';
          warnings.push(e instanceof HostError ? e.code : 'wewnetrzny');
        }
      }
      return { ok: true, typ: 'deliver', sciezkaMd: saved.relativeMdPath, paczka: saved.bundle, prompt, ostrzezenia: warnings };
    }

    case 'status': {
      const bundleId = verifyBundleId(req.idPaczki);
      const project = await projectForStatus(bins, ctx.dir, req.origin);
      return { ok: true, typ: 'status', ...(await readStatus(project, bundleId)) };
    }

    case 'wyjasnij': {
      const bundleId = verifyBundleId(req.idPaczki);
      if (typeof req.numer !== 'number' || (req.historyjka !== undefined && typeof req.historyjka !== 'boolean') || typeof req.komentarz !== 'string') {
        throw new HostError('zadanie_niepoprawne', 'wyjasnij: numer, komentarz required');
      }
      const project = await projectForStatus(bins, ctx.dir, req.origin);
      try {
        const result = await writeStatus(project, { bundle: bundleId, number: req.numer, state: 'done', comment: req.komentarz, story: req.historyjka === true }, 'question');
        return { ok: true, typ: 'wyjasnij', wynik: result.written ? 'zapisano' : 'juz_rozstrzygniete' };
      } catch (e) {
        if (e instanceof StatusError) throw new HostError('status_niezapisany', e.message);
        throw e;
      }
    }

    case 'obecnosc': {
      const project = await projectForStatus(bins, ctx.dir, req.origin);
      return { ok: true, typ: 'obecnosc', czeka: await readPresence(project) };
    }

    case 'prompt': {
      const bundleId = verifyBundleId(req.idPaczki);
      const agent = parseIdentity(req.agent);
      const project = await projectForOrigin(bins, ctx.dir, req.origin);
      const bundle = await existingBundlePath(project, bundleId);
      const delivery = await sendPrompt(bins, project, agent, agentMessage(bundle.absoluteMdPath));
      return { ok: true, typ: 'prompt', prompt: delivery.prompt, ostrzezenia: delivery.warnings };
    }

    case 'wybierz_folder':
      return { ok: true, typ: 'wybierz_folder', folder: await chooseFolder(bins, req.prompt) };

    default:
      throw new HostError('zadanie_niepoprawne', 'unknown request type');
  }
}

/** Always returns a response (never throws) so the host replies even to malformed input. `hostRange` is injectable for tests. */
export async function handleRequest(
  ctx: HostContext,
  raw: unknown,
  hostRange: ProtocolRange = PROTOCOL_RANGE,
): Promise<HostResponse> {
  const req = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const requestId = typeof req.idZadania === 'string' && REQUEST_ID_PATTERN.test(req.idZadania) ? req.idZadania : '';
  // Version mismatch carries the host ceiling; other errors echo the request version.
  let errorVersion = hostRange.do;
  try {
    const sender = messageRange(req.zakres, req.wersja);
    const chosen = sender === null ? null : commonVersion(sender, hostRange);
    if (chosen === null || sender === null) {
      throw new HostError('wersja_nieobslugiwana', `host supports protocol ${hostRange.do}`);
    }
    const low = Math.max(sender.od, hostRange.od);
    const requestVersion = typeof req.wersja === 'number' && Number.isInteger(req.wersja) ? req.wersja : null;
    const inIntersection = requestVersion !== null && requestVersion >= low && requestVersion <= chosen;
    // Ping may use any envelope version as long as ranges overlap and returns the highest common version.
    // Other requests accept any integer in the overlap (after a SW restart the client falls back to the lower bound).
    if (req.typ !== 'ping' && !inIntersection) {
      throw new HostError('wersja_nieobslugiwana', `host supports protocol ${hostRange.do}`);
    }
    errorVersion = requestVersion ?? chosen;
    if (requestId === '') throw new HostError('zadanie_niepoprawne', 'missing or invalid idZadania');
    const payload = await dispatch(ctx, req);
    const envelope = { wersja: req.typ === 'ping' ? chosen : requestVersion!, idZadania: requestId } as const;
    if (req.typ === 'ping' && payload.ok === true && payload.typ === 'ping') {
      return { ...payload, zakres: { od: hostRange.od, do: hostRange.do }, ...envelope } as HostResponse;
    }
    return { ...payload, ...envelope } as HostResponse;
  } catch (e) {
    const version = e instanceof HostError && e.code === 'wersja_nieobslugiwana' ? hostRange.do : errorVersion;
    // Cast needed because production `wersja` is narrowed to 2 while tests inject wider ranges.
    if (e instanceof HostError) {
      return {
        ok: false,
        kod: e.code,
        blad: e.message,
        ...(e.root !== undefined ? { korzen: e.root } : {}),
        wersja: version,
        idZadania: requestId,
      } as HostResponse;
    }
    return { ok: false, kod: 'wewnetrzny', blad: 'unexpected host error', wersja: version, idZadania: requestId } as HostResponse;
  }
}

/** Error response when host context itself could not be initialized (e.g. missing config.json). */
export function errorResponse(raw: unknown, error: HostError): HostResponse {
  const req = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const requestId = typeof req.idZadania === 'string' && REQUEST_ID_PATTERN.test(req.idZadania) ? req.idZadania : '';
  return { ok: false, kod: error.code, blad: error.message, wersja: PROTOCOL_VERSION, idZadania: requestId };
}
