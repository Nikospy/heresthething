import { promises as fs } from 'node:fs';

const [modulePath, dir, role, origin] = process.argv.slice(2);
const release = new Promise(resolve => process.on('message', msg => { if (msg === 'release') resolve(); }));

const origReadFile = fs.readFile;
fs.readFile = async (...args) => {
  const result = await origReadFile(...args);
  if (String(args[0]).endsWith('/mapowania.json')) {
    process.send('read');
    if (role === 'first') await release;
  }
  return result;
};

const origMkdir = fs.mkdir;
let reported = false;
fs.mkdir = async (...args) => {
  try {
    return await origMkdir(...args);
  } catch (e) {
    if (String(args[0]).endsWith('/mapowania.json.lock') && e.code === 'EEXIST' && !reported) {
      reported = true;
      process.send('locked');
    }
    throw e;
  }
};

try {
  const { saveMapping } = await import(modulePath);
  await saveMapping(dir, origin, `/repo/${role}`);
  process.disconnect();
} catch (e) {
  process.send({ error: String(e) });
  process.exitCode = 1;
  process.disconnect();
}
