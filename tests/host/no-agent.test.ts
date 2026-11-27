import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { beforeAll, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION } from '../../src/shared/protocol';
import { encodeFrame } from '../../src/host/framing';
import { initRepo, realBinaries, tempDir } from './helpers';

/**
 * S-27: real host process and real native-messaging frames. Saving notes does
 * not require any agent or Herdr: `deliver` without `agent` writes to disk and
 * never attempts prompt delivery.
 */

const EXT_ID = 'hlpoejokkmdlocmplaodddcgcimfmpoi';
const CALLER = `chrome-extension://${EXT_ID}/`;
const ORIGIN = 'https://staging.example.com';
const base = tempDir('herestt-no-agent-');
const installDir = join(base, 'herestt');
const repo = initRepo(base, 'app');
const herdrLog = join(base, 'herdr-calls.txt');

const withoutHerdr = (): { git: string; lsof: string } => {
  const { git, lsof } = realBinaries();
  return { git, lsof };
};

function writeConfig(binarki: Record<string, string>): void {
  writeFileSync(join(installDir, 'config.json'), JSON.stringify({ wersja: 1, idWtyczki: EXT_ID, binarki }));
  chmodSync(join(installDir, 'config.json'), 0o600);
}

/** Working Herdr binary that reports no agents in the project and logs every invocation. */
function emptyHerdr(): string {
  const scriptPath = join(base, 'herdr-empty');
  writeFileSync(
    scriptPath,
    `#!${process.execPath}\nrequire('fs').appendFileSync(${JSON.stringify(herdrLog)}, process.argv.slice(2).join(' ') + '\\n');\nconsole.log(JSON.stringify({ result: { agents: [] } }));\n`,
  );
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

beforeAll(async () => {
  mkdirSync(installDir, { mode: 0o700 });
  await build({
    entryPoints: [join(import.meta.dirname, '../../src/host/host.ts')],
    outfile: join(installDir, 'host.mjs'),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    logLevel: 'silent',
    define: { BUILD_HASH: JSON.stringify('test-hash') },
  });
});

async function send(requests: unknown[]): Promise<Array<Record<string, unknown>>> {
  const proc = spawn(process.execPath, [join(installDir, 'host.mjs'), CALLER], { env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME! } });
  const chunks: Buffer[] = [];
  proc.stdout.on('data', (d: Buffer) => chunks.push(d));
  proc.stdin.end(Buffer.concat(requests.map(r => encodeFrame(r, 64 << 20))));
  await new Promise(r => proc.once('exit', r));
  const buf = Buffer.concat(chunks);
  const responses: Array<Record<string, unknown>> = [];
  for (let i = 0; i < buf.length; ) {
    const len = buf.readUInt32LE(i);
    responses.push(JSON.parse(buf.subarray(i + 4, i + 4 + len).toString('utf8')) as Record<string, unknown>);
    i += 4 + len;
  }
  return responses;
}

const req = (typ: string, rest: Record<string, unknown> = {}) => ({
  wersja: PROTOCOL_VERSION,
  idZadania: `t-${typ}-${Math.random().toString(36).slice(2, 8)}`,
  typ,
  ...rest,
});
const bundle = (id: string) => ({ origin: ORIGIN, idPaczki: id, markdown: '# Notes\n\nNOTE-BODY', json: '{"uwagi":[{"numer":1}]}', zrzuty: [] });
const notesMd = (id: string) => join(repo, '.herestt', id, 'uwagi.md');

async function mapProject(): Promise<void> {
  expect(await send([req('mapuj', { origin: ORIGIN, projekt: repo })])).toMatchObject([{ ok: true, typ: 'mapuj', projekt: repo }]);
}

describe('deliver without agent (S-27)', () => {
  it('git and lsof only: empty agent list with no error, save succeeds, retry is idempotent', async () => {
    writeConfig(withoutHerdr());
    await mapProject();
    expect(await send([req('agents', { origin: ORIGIN })])).toMatchObject([{ ok: true, typ: 'agents', projekt: repo, agenci: [], ostrzezenia: [] }]);

    const id = '2026-11-09-1500-aaaaaa';
    expect(await send([req('deliver', bundle(id))])).toMatchObject([
      { ok: true, typ: 'deliver', paczka: 'zapisana', prompt: 'pominiety', sciezkaMd: `.herestt/${id}/uwagi.md` },
    ]);
    expect(existsSync(join(repo, '.scratch'))).toBe(false);
    expect(readFileSync(notesMd(id), 'utf8')).toContain('NOTE-BODY');
    expect(await send([req('deliver', bundle(id))])).toMatchObject([{ ok: true, typ: 'deliver', paczka: 'istniejaca', prompt: 'pominiety' }]);
  });

  it.each([
    ['null', null],
    ['string', 'codex'],
    ['incomplete identity', { paneId: 'w1:p1' }],
    ['wrong field type', { paneId: 1, terminalId: 't', sesjaAgenta: null }],
  ])('provided but invalid agent identity (%s): rejected and nothing written', async (_desc, agent) => {
    writeConfig(withoutHerdr());
    await mapProject();
    const id = `2026-11-09-1501-b${Math.random().toString(36).slice(2, 7).padEnd(5, '0')}`;
    expect(await send([req('deliver', { ...bundle(id), agent })])).toMatchObject([{ ok: false, kod: 'zadanie_niepoprawne' }]);
    expect(existsSync(notesMd(id))).toBe(false);
  });

  it('Herdr installed but no agent in project: same save path and no prompt sent', async () => {
    writeConfig({ ...withoutHerdr(), herdr: emptyHerdr() });
    await mapProject();
    expect(await send([req('agents', { origin: ORIGIN })])).toMatchObject([{ ok: true, agenci: [] }]);
    const id = '2026-11-09-1502-cccccc';
    expect(await send([req('deliver', bundle(id))])).toMatchObject([{ ok: true, paczka: 'zapisana', prompt: 'pominiety' }]);
    expect(existsSync(notesMd(id))).toBe(true);
    expect(readFileSync(herdrLog, 'utf8')).not.toContain('prompt');
  });
});
