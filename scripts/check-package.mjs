/** Packs the library, installs the result in an empty project, and uses it there like a user would. */
import { execFileSync, execSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const dir = mkdtempSync(join(tmpdir(), 'outbox-package-'));
const inDir = (command) => execSync(command, { cwd: dir, stdio: ['ignore', 'pipe', 'inherit'] }).toString();

try {
  const packed = JSON.parse(execSync(`npm pack --silent --json --pack-destination "${dir}"`, { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] }).toString());
  const { filename, files, size } = Array.isArray(packed) ? packed[0] : Object.values(packed)[0];
  const unexpected = files.map((f) => f.path).filter((path) => !/^(package\.json|README\.md|LICENSE|dist\/[\w-]+\.(js|d\.ts))$/.test(path));
  if (unexpected.length > 0) throw new Error(`These files must not be in the package: ${unexpected.join(', ')}`);
  for (const needed of ['README.md', 'LICENSE', 'dist/index.js', 'dist/index.d.ts']) {
    if (!files.some((f) => f.path === needed)) throw new Error(`${needed} is missing from the package`);
  }

  writeFileSync(join(dir, 'package.json'), '{ "private": true }');
  inDir(`npm install --no-audit --no-fund --prefer-offline ./${filename} pg typescript @types/node@22 @types/pg`);

  const use = `
    const settings = { host: '127.0.0.1', port: 1, secure: false, auth: { user: 'u', pass: 'p' } };
    const outbox = createOutbox({ db: new pg.Pool(), transport: settings, imap: settings });
    if (typeof outbox.send !== 'function' || typeof outbox.cancel !== 'function' || typeof fromPrisma7 !== 'function') throw new Error('Broken exports');
    console.log('ok');`;
  writeFileSync(join(dir, 'esm.mjs'), `import pg from 'pg';\nimport { createOutbox, fromPrisma7 } from 'nodemailer-outbox';${use}`);
  writeFileSync(join(dir, 'cjs.cjs'), `const pg = require('pg');\nconst { createOutbox, fromPrisma7 } = require('nodemailer-outbox');${use}`);
  for (const file of ['esm.mjs', 'cjs.cjs']) {
    if (execFileSync(process.execPath, [file], { cwd: dir }).toString().trim() !== 'ok') throw new Error(`${file} did not work`);
  }

  // The types must work without extra settings, from both module systems, and must not be "any".
  const types = `
    declare const pool: pg.Pool;
    const settings = { host: 'h', port: 1, secure: true, auth: { user: 'u', pass: 'p' } };
    const outbox = createOutbox({ db: pool, transport: settings, imap: settings, canSend: async () => true });
    outbox.on('unknown', (email) => outbox.resolve(email.id, 'sent'));
    outbox.on('sent', (email) => outbox.getByKey(email.key));
    outbox.on('failed', (email) => email.failure?.reason === 'recipient' && outbox.cancel(email.id));
    // @ts-expect-error there is no such reason
    outbox.on('failed', (email) => email.failure?.reason === 'weather');
    // @ts-expect-error there is no such answer
    outbox.resolve('id', 'maybe');`;
  writeFileSync(join(dir, 'esm.mts'), `import pg from 'pg';\nimport { createOutbox } from 'nodemailer-outbox';${types}`);
  writeFileSync(join(dir, 'cjs.cts'), `import pg = require('pg');\nimport { createOutbox } from 'nodemailer-outbox';${types}`);
  inDir('npx tsc --noEmit --strict --target es2023 --module nodenext --types node esm.mts cjs.cts');

  console.log(`${filename}: ${files.length} files, ${Math.round(size / 1024)} kB. Import, require and types work.`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
