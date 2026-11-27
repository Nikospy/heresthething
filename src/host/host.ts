import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LIMITS, PROTOCOL_VERSION, type HostResponse } from '../shared/protocol';
import { HostError } from './errors';
import { writeLogEntry } from './journal';
import { errorResponse, handleRequest, type HostContext } from './dispatcher';
import { loadConfig } from './config';
import { encodeFrame, readFrames } from './framing';

/**
 * Native messaging host entry point. Chrome executes the launcher written by
 * the installer, which runs `exec <node> <dir>/host.mjs <origin>`.
 *
 * Config, mappings, and logs live alongside this file (`~/.config/herestt/`
 * globally, or `<profile>/herestt/` in E2E runs).
 */

const hostDir = dirname(fileURLToPath(import.meta.url));

function send(response: HostResponse): void {
  let frame: Buffer;
  try {
    frame = encodeFrame(response, LIMITS.responseBytes);
  } catch {
    frame = encodeFrame(
      { ok: false, kod: 'za_duzy', blad: 'response exceeded byte limit', wersja: PROTOCOL_VERSION, idZadania: response.idZadania },
      LIMITS.responseBytes,
    );
  }
  process.stdout.write(frame);
}

async function initContext(): Promise<HostContext> {
  const config = await loadConfig(hostDir);
  // Chrome passes the caller origin as argv[2]. allowed_origins already filters it,
  // but we double-check here in case the manifest was edited manually.
  const caller = process.argv[2];
  if (caller !== `chrome-extension://${config.idWtyczki}/`) {
    throw new HostError('konfiguracja', "unknown caller — host only accepts the Here's the Thing extension");
  }
  return { dir: hostDir, config };
}

/**
 * Extension 0.1.0 still had a local Wi-Fi sharing channel (`udostepnianie`).
 * Since 0.2.0 the local HTTP server is gone (tablet connects via browser WebRTC),
 * so requests with an `idZadania` receive a `niedozwolone` error in the legacy envelope.
 */
function rejectLegacyShare(request: Record<string, unknown>): Record<string, unknown> | null {
  const requestId = request.idZadania;
  if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(requestId)) return null;
  return {
    kanal: 'udostepnianie',
    wersja: 1,
    typ: 'blad',
    idZadania: requestId,
    kod: 'niedozwolone',
    blad: 'This operation is no longer available over local Wi-Fi.',
  };
}

async function main(): Promise<void> {
  let ctx: HostContext | HostError;
  try {
    ctx = await initContext();
  } catch (e) {
    ctx = e instanceof HostError ? e : new HostError('konfiguracja', 'failed to load config');
  }

  try {
    for await (const request of readFrames(process.stdin, LIMITS.messageBytes)) {
      if (typeof request === 'object' && request !== null && 'kanal' in request && request.kanal === 'udostepnianie') {
        const rejection = rejectLegacyShare(request as Record<string, unknown>);
        if (rejection !== null) {
          process.stdout.write(encodeFrame(rejection, LIMITS.responseBytes));
          await writeLogEntry(hostDir, { typ: 'udostepnianie', idZadania: '', ok: false, kod: 'niedozwolone', ms: 0 });
        }
        continue;
      }
      const start = performance.now();
      const response = ctx instanceof HostError ? errorResponse(request, ctx) : await handleRequest(ctx, request);
      send(response);
      const reqType = typeof (request as { typ?: unknown } | null)?.typ === 'string' ? String((request as { typ: string }).typ).slice(0, 20) : '?';
      // Successful pings are polled every few seconds from the connect page — skip logging them so useful entries stay in host.log.
      if (reqType !== 'ping' || !response.ok) {
        await writeLogEntry(hostDir, {
          typ: reqType,
          idZadania: response.idZadania,
          ok: response.ok,
          ...(response.ok ? {} : { kod: response.kod }),
          ...('paczka' in response ? { paczka: response.paczka } : {}),
          ...('prompt' in response ? { prompt: response.prompt } : {}),
          ...('projekt' in response && typeof response.projekt === 'string' ? { projekt: response.projekt } : {}),
          ms: Math.round(performance.now() - start),
        });
      }
    }
  } catch (e) {
    // Malformed frame (oversized or invalid JSON): reply with error and exit because the framing stream is desynchronized.
    const err = e instanceof HostError ? e : new HostError('wewnetrzny', 'input read error');
    send(errorResponse(null, err));
    await writeLogEntry(hostDir, { typ: '?', idZadania: '', ok: false, kod: err.code, ms: 0 });
  }
}

await main();
