import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import { createHarness, ROOT, runInstaller, type TestHarness } from './installer-helpers';

/** Shared harness for `doctor` tests: pre-installed environment, `mcp get` stubs, and runner. */

export const DEV_ID = readFileSync(join(ROOT, 'src/shared/extension-id.txt'), 'utf8').trim();

/** Agent stub extended with `mcp get`; delegates `add`/`remove` to the original stub from `installer-helpers`. */
const GET_STUB = `#!/bin/sh
name="$(basename "$0")"
if [ "$1 $2" = "mcp get" ]; then
  echo "$name $*" >> "$STUB_LOG"
  [ -e "$STUB_STORE/$name.$3" ] || exit 1
  case "$DOCTOR_GET_MODE" in
    junk) head -c 1048576 /dev/urandom; echo "CANARY-TOKEN-sk-abcdefghijklmnopqrstuvwx" ;;
    binary) head -c 8192 /dev/urandom ;;
    other) echo "Args: /somewhere/else/mcp.mjs" ;;
    *) echo "Command: node"; echo "Args: $DOCTOR_MCP_PATH"; echo "TOKEN=CANARY-TOKEN-sk-abcdefghijklmnopqrstuvwx" ;;
  esac
  exit 0
fi
exec "$(dirname "$0")/$name.orig" "$@"
`;

export function addMcpGetStub(h: TestHarness, agent: 'claude' | 'codex'): void {
  const path = join(h.bin, agent);
  if (!existsSync(path)) return;
  renameSync(path, `${path}.orig`);
  writeFileSync(path, GET_STUB, { mode: 0o755 });
  chmodSync(path, 0o755);
}

/** Places the extension directory inside the default Chrome profile so the installer/doctor detects it. */
export function addExtensionToProfile(h: TestHarness, id = DEV_ID): void {
  mkdirSync(join(h.home, 'Library/Application Support/Google/Chrome/Default/Extensions', id), { recursive: true });
}

export const configFile = (h: TestHarness, name: string): string => join(h.profile, 'herestt', name);
export const chromeManifest = (h: TestHarness): string => join(h.profile, 'NativeMessagingHosts/com.herestt.host.json');

export function installedHarness(base: string, agents: Array<'claude' | 'codex'> = ['claude', 'codex']): TestHarness {
  const h = createHarness(base, agents);
  const res = runInstaller(['--yes', '--browsers', 'chrome', '--agents', 'claude', '--profile', h.profile], h.env());
  expect(res.code, res.stdout + res.stderr).toBe(0);
  for (const agent of agents) addMcpGetStub(h, agent);
  addExtensionToProfile(h);
  return h;
}

export function runDoctorCli(h: TestHarness, extra: Record<string, string> = {}): ReturnType<typeof runInstaller> {
  return runInstaller(['doctor', '--profile', h.profile], h.env({ DOCTOR_MCP_PATH: configFile(h, 'mcp.mjs'), ...extra }));
}
