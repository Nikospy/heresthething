// Install smoke test: runs the launcher the way Chrome does when started from the Dock
// (minimal launchd env: PATH=/usr/bin:/bin:/usr/sbin:/sbin, no HERDR_*),
// sends one `ping` frame, and verifies the response.
import { spawn } from 'node:child_process';
import { userInfo } from 'node:os';

const [launcher, id] = process.argv.slice(2);
const request = Buffer.from(JSON.stringify({ wersja: 2, idZadania: 'install', typ: 'ping' }));
const header = Buffer.alloc(4);
header.writeUInt32LE(request.length, 0);

const child = spawn(launcher, [`chrome-extension://${id}/`], {
  env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: userInfo().homedir, USER: userInfo().username },
});
const chunks = [];
child.stdout.on('data', d => chunks.push(d));
child.stderr.on('data', d => process.stderr.write(d));
child.stdin.end(Buffer.concat([header, request]));
const exitCode = await new Promise(r => child.once('exit', r));
const buf = Buffer.concat(chunks);
let response = null;
try {
  response = JSON.parse(buf.subarray(4, 4 + buf.readUInt32LE(0)).toString('utf8'));
} catch {
  // Handled below.
}
if (exitCode !== 0 || response?.ok !== true || response.typ !== 'ping') {
  console.error(`smoke check: exit=${exitCode}, response=${JSON.stringify(response)}`);
  process.exit(1);
}
console.log(`smoke check: ping OK (host ${response.wersjaHosta}, protocol ${response.wersja}, launchd PATH)`);
