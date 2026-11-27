import { promises as fsp } from 'node:fs';
import { join } from 'node:path';

/**
 * Reports which agents are registered according to the install journal (S-32).
 *
 * Ping carries only this small list from `instalacja.json`: two possible names,
 * no paths and no other journal contents. The reader is intentionally lenient
 * because ping doubles as the install smoke check, so a missing, symlinked, or
 * malformed journal must never break ping.
 */

export const INSTALL_JOURNAL_FILE = 'instalacja.json';
const MAX_BYTES = 256 * 1024;
const KNOWN_AGENTS = ['claude', 'codex'] as const;

/**
 * `null` = unknown (missing or unreadable journal).
 * `[]` = journal exists, but no agents were registered or the install was reverted.
 */
export async function registeredAgents(dir: string): Promise<string[] | null> {
  try {
    const file = join(dir, INSTALL_JOURNAL_FILE);
    const st = await fsp.lstat(file);
    if (!st.isFile() || st.size > MAX_BYTES) return null;
    const data: unknown = JSON.parse(await fsp.readFile(file, 'utf8'));
    if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
    const d = data as Record<string, unknown>;
    if (d.stan === 'cofniecie') return [];
    if (!Array.isArray(d.kroki)) return null;
    const targets = new Set<string>();
    for (const step of d.kroki as unknown[]) {
      if (typeof step !== 'object' || step === null) continue;
      const s = step as Record<string, unknown>;
      if (s.rodzaj === 'mcp' && s.ok === true && typeof s.cel === 'string') targets.add(s.cel);
    }
    return KNOWN_AGENTS.filter(a => targets.has(a));
  } catch {
    return null;
  }
}
