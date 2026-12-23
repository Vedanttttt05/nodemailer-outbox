/**
 * Sends 20 real emails from your Gmail account to an address you own, then reports what Gmail did
 * to their headers and how long they took to show up in Sent. See .env.example for the settings.
 *
 *   npm run experiment:gmail                        20 emails, asks before sending
 *   npm run experiment:gmail -- --duplicate-test    22 emails: adds a pair that shares its IDs
 *   npm run experiment:gmail -- --yes               does not ask (needed without a terminal)
 *
 * Needs a Node version that runs TypeScript files directly (22.18+ or 24+).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { formatReport, redact, runExperiment } from './lib/experiment.ts';

const { values: flags } = parseArgs({
  options: {
    yes: { type: 'boolean', default: false },
    'duplicate-test': { type: 'boolean', default: false },
    'max-wait': { type: 'string', default: '45' },
  },
});

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

try {
  process.loadEnvFile('.env');
} catch {
  fail('No .env file found. Copy .env.example to .env and fill it in.');
}

function setting(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) fail(`${name} is missing in .env (see .env.example).`);
  return value;
}

const user = setting('GMAIL_USER');
const pass = setting('GMAIL_APP_PASSWORD').replace(/\s+/g, ''); // Google shows it in groups of four
const to = setting('EXPERIMENT_TO');
const maxWaitSeconds = Number(flags['max-wait']);
if (!(maxWaitSeconds > 0)) fail('--max-wait must be a number of seconds.');

const mailboxOf = (address: string) => {
  const [local = '', domain = ''] = address.toLowerCase().split('@');
  const name = local.split('+')[0]!;
  return /^(gmail|googlemail)\.com$/.test(domain) ? `${name.replaceAll('.', '')}@gmail.com` : `${name}@${domain}`;
};
if (mailboxOf(user) === mailboxOf(to)) {
  console.warn('Warning: EXPERIMENT_TO is the sending mailbox itself. Gmail may store such emails differently,');
  console.warn('so the results may not hold for normal recipients. A different mailbox is better.\n');
}

const total = 20 + (flags['duplicate-test'] ? 2 : 0);
console.log(`This sends ${total} real emails from ${user} to ${to}.`);
if (!flags.yes) {
  if (!process.stdin.isTTY) fail('Add --yes to send without being asked.');
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await prompt.question('Type "send" to continue: ');
  prompt.close();
  if (answer.trim().toLowerCase() !== 'send') fail('Nothing was sent.');
}

try {
  const result = redact(
    await runExperiment({
      smtp: { host: 'smtp.gmail.com', port: 465, secure: true, auth: { user, pass } },
      imap: { host: 'imap.gmail.com', port: 993, secure: true, auth: { user, pass } },
      from: user,
      to,
      count: 20,
      duplicateTest: flags['duplicate-test'],
      pollMs: 500,
      maxWaitMs: maxWaitSeconds * 1000,
      onProgress: (line) => console.log(line),
    }),
    [user, to, pass],
  );
  mkdirSync('experiment-results', { recursive: true });
  const file = `experiment-results/${result.runId}.json`;
  writeFileSync(file, JSON.stringify(result, null, 2) + '\n');
  console.log(formatReport(result));
  console.log(`\nDetails saved to ${file} (your addresses and password are not in it).`);
} catch (error) {
  const e = error as { code?: string; authenticationFailed?: boolean; message?: string };
  if (e.authenticationFailed || e.code === 'EAUTH') {
    fail('Gmail refused the login. Use an app password (needs 2-Step Verification), not your normal password.');
  }
  fail(`The experiment stopped before sending: ${e.message ?? String(error)}`);
}
