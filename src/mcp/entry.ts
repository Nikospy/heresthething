import { createInterface } from 'node:readline';
import { McpServer } from './server';
import { Inbox } from './inbox';
import { findProject } from './project';

declare const PACKAGE_VERSION: string;

export { findProject };

const inbox = new Inbox(findProject(process.cwd()));
await inbox.rememberExisting().catch(err => console.error(`[herestt] ${String(err)}`));

// stdout belongs to the MCP protocol; diagnostics go exclusively to stderr.
const version = typeof PACKAGE_VERSION === 'string' ? PACKAGE_VERSION : '0.2.1';
const server = new McpServer(inbox, response => process.stdout.write(JSON.stringify(response) + '\n'), version);

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', line => {
  if (line.trim() === '') return;
  server.handleLine(line).catch(err => console.error(`[herestt] ${String(err)}`));
});
input.on('close', () => process.exit(0));
