/** Runs scripts/gmail-crash-test.ts against the fake mailbox, so it is known to work before it meets Gmail. */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FAKE_AUTH } from './support/fake-mailbox.ts';
import { setup } from './support/setup.ts';
import type { TestSetup } from './support/setup.ts';

const script = resolve(import.meta.dirname, '../scripts/gmail-crash-test.ts');
// The script is a TypeScript file run directly by Node, which needs 22.18+ or 24+.
const runsTypeScript = Boolean((process.features as { typescript?: unknown }).typescript);

type Cleanup = Parameters<typeof setup>[0];

async function prepare(cleanup: Cleanup, pass = FAKE_AUTH.pass) {
  const t = await setup(cleanup);
  const cwd = mkdtempSync(join(tmpdir(), 'outbox-gmail-'));
  cleanup(async () => rmSync(cwd, { recursive: true, force: true }));
  // Every server is named here, so nothing can reach Gmail.
  const env = {
    GMAIL_USER: FAKE_AUTH.user,
    GMAIL_APP_PASSWORD: pass,
    EXPERIMENT_TO: 'customer@example.test',
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(t.mailbox.smtpPort),
    IMAP_HOST: '127.0.0.1',
    IMAP_PORT: String(t.mailbox.imapPort),
    GMAIL_TEST_DATABASE_URL: t.url,
  };
  writeFileSync(join(cwd, '.env'), Object.entries(env).map(([name, value]) => `${name}=${value}\n`).join(''));

  const run = async (...args: string[]): Promise<string> => {
    const child = spawn(process.execPath, [script, ...args], { cwd, env: { PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    const exited = new Promise((done) => child.once('close', done));
    // During `send`, the first attempt can still be alive.
    const timer = setInterval(() => args[0] !== 'send' && void skipWaiting(t), 100);
    cleanup(async () => {
      child.kill('SIGKILL');
      await exited; // its folder can't be deleted while it runs
    });
    await exited;
    clearInterval(timer);
    return output;
  };
  const row = async () => (await t.pool.query('SELECT state, attempt, confirmed_by FROM nodemailer_outbox.emails')).rows[0];
  return { t, run, row };
}

/** The first attempt belongs to a dead process, so its lease can end early. So can the waits between Sent checks. */
async function skipWaiting(t: TestSetup): Promise<void> {
  await t.pool
    .query(
      `UPDATE nodemailer_outbox.emails SET lease_until = now() - interval '1 minute'
         WHERE attempt = 1 AND state IN ('sending', 'unknown');
       UPDATE nodemailer_outbox.emails SET next_check_at = now(), checks_started_at = now() - interval '1 minute'
         WHERE next_check_at > now() AND next_check_at < now() + interval '40 seconds'`,
    )
    .catch(() => {});
}

// Each test starts up to five processes, one after the other. That is slow on a busy computer.
describe.runIf(runsTypeScript).concurrent('scripts/gmail-crash-test.ts', { timeout: 90_000 }, () => {
  it('asks before it sends', async ({ onTestFinished }) => {
    const { t, run } = await prepare(onTestFinished);
    expect(await run('send')).toContain('Add --yes to send without being asked');
    expect(t.mailbox.accepted).toHaveLength(0);
  });

  it('sends normally', async ({ onTestFinished }) => {
    const { t, run, row } = await prepare(onTestFinished);
    expect(await run('send', '--yes')).toMatch(/Copies in Sent: +1\n/);
    expect(await row()).toEqual({ state: 'sent', attempt: 1, confirmed_by: 'smtp' });
    expect(t.mailbox.accepted).toHaveLength(1);
  });

  it('says what to do when the login is refused', async ({ onTestFinished }) => {
    const { t, run } = await prepare(onTestFinished, 'wrong');
    expect(await run('send', '--yes')).toContain('Sending is paused. Fix the cause');
    expect(await run('reset')).toContain('All test emails are forgotten');
    expect(await run('status')).toContain('No test emails');
    expect(t.mailbox.accepted).toHaveLength(0);
  });

  it('dies after the email was accepted, and a new worker finds it in Sent', async ({ onTestFinished }) => {
    const { t, run, row } = await prepare(onTestFinished);
    expect(await run('send', '--kill', 'after-accepted', '--yes')).toMatch(/accepted the email: 250 .*\n.*still says "sending"/);
    expect(await row()).toMatchObject({ state: 'sending', attempt: 1 });
    expect(t.mailbox.accepted).toHaveLength(1);

    expect(await run('worker')).toMatch(/Copies in Sent: +1\n/);
    expect(await row()).toEqual({ state: 'sent', attempt: 1, confirmed_by: 'sent-folder' });
    expect(t.mailbox.accepted).toHaveLength(1);
  });

  it('dies before connecting, and resends only when told to', async ({ onTestFinished }) => {
    const { t, run, row } = await prepare(onTestFinished);
    expect(await run('send', '--kill', 'before-smtp', '--yes')).toContain('No connection to the mail server was opened');
    expect(await row()).toMatchObject({ state: 'sending', attempt: 1 });
    expect(t.mailbox.smtp.counts.connections).toBe(0);

    const restarted = await run('worker', '--watch', '1');
    expect(restarted).toContain('*** ALERT "unknown"');
    expect(restarted).toContain('No resend: unknown, attempt 1');
    expect(restarted).toMatch(/Copies in Sent: +0\n/);
    expect(t.mailbox.smtp.counts.connections).toBe(0);
    expect(await run('send', '--yes')).toContain('is not finished (unknown)');

    const resent = await run('resend', '--yes');
    expect(resent).toContain(`'resend') returned state "queued"`);
    expect(resent).toMatch(/Copies in Sent: +1\n/);
    expect(resent).not.toContain('duplicate');
    expect(await row()).toEqual({ state: 'sent', attempt: 2, confirmed_by: 'smtp' });
    expect(t.mailbox.accepted).toHaveLength(1);
  });
});
