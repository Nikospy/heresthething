import { promises as fsp } from 'node:fs';
import { join } from 'node:path';

/**
 * `host.log` stored next to the installed host. Chrome swallows host stderr,
 * so this log provides basic local debugging.
 *
 * Entries contain metadata only: request type, request ID, status, timing.
 * Never note content, base64 images, prompt text, or external tool output.
 */

export const LOG_FILE = 'host.log';
const MAX_BYTES = 1024 * 1024;

export type LogEntry = {
  typ: string;
  idZadania: string;
  ok: boolean;
  kod?: string;
  paczka?: string;
  prompt?: string;
  projekt?: string;
  ms: number;
};

export async function writeLogEntry(dir: string, entry: LogEntry): Promise<void> {
  const file = join(dir, LOG_FILE);
  try {
    try {
      if ((await fsp.stat(file)).size > MAX_BYTES) await fsp.rename(file, `${file}.1`);
    } catch {
      // Missing log file: nothing to rotate.
    }
    await fsp.appendFile(file, `${JSON.stringify({ t: new Date().toISOString(), pid: process.pid, ...entry })}\n`, { mode: 0o600 });
  } catch {
    // Logging is best-effort: a write failure must never break a request.
  }
}
