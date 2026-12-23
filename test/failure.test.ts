/** `email.failure`: what the last attempt failed on, through real connections. */
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { FakeMailboxOptions } from './support/fake-mailbox.ts';
import type { SmtpHook, SmtpStep } from './support/fake-smtp.ts';
import { anEmail, setup, waitFor, waitForState } from './support/setup.ts';

const ONCE = { retry: { maxAttempts: 1 } };

describe('a failed email', () => {
  it.concurrent.for<[string, SmtpStep, string, number | null]>([
    ['recipient', 'rcpt', '550 5.1.1 No such user', 550],
    ['recipient', 'rcpt', '450 4.2.1 Try later', 450],
    ['sender', 'mail', '553 5.7.1 Sender address rejected: not owned by user', 553],
    ['content', 'mail', '552 5.3.4 Message size exceeds fixed limit', 552],
    ['content', 'message', '554 5.7.1 Looks like spam', 554],
    ['content', 'ehlo', '250-fake.test\r\n250-AUTH PLAIN\r\n250 SIZE 10', null], // Nodemailer doesn't even try
    ['connection', 'rcpt', '421 4.7.0 Closing connection', 421],
    ['connection', 'connect', '421 4.7.0 Too many connections', 421],
    ['connection', 'rcpt', 'drop', null],
    ['other', 'data', '451 4.3.0 Local error', 451],
    ['other', 'auth', '454 4.7.0 Too many sign-in attempts', 454],
  ])('blames the %s, at "%s": %s', async ([reason, step, reply, replyCode], { onTestFinished }) => {
    const { outbox, events } = await setup(onTestFinished, { onSmtp: (name) => (name === step ? reply : undefined) }, ONCE);
    const { id, failure } = await outbox.send(anEmail());
    expect(failure).toBeNull();
    outbox.start();
    expect(await waitForState(outbox, id, 'failed')).toMatchObject({ failure: { reason, replyCode }, error: expect.any(String) });
    const event = await waitFor(() => events.find((e) => e.name === 'failed'));
    expect(event.args[0].failure).toEqual({ reason, replyCode });
  });

  /** Gmail and many others let the client send MAIL, RCPT and DATA at once. */
  it.concurrent.for<[string, SmtpHook, number]>([
    ['recipient', (step) => (step === 'rcpt' ? '550 5.1.1 No such user' : step === 'data' ? '503 5.5.1 No valid recipients' : undefined), 550],
    // The server refuses RCPT TO as well then, but only because of the sender.
    ['sender', (step) => (step === 'mail' ? '550 5.7.1 Sender refused' : step === 'rcpt' || step === 'data' ? '503 5.5.1 Need MAIL first' : undefined), 550],
  ])('blames the %s with PIPELINING too', async ([reason, refuse, replyCode], { onTestFinished }) => {
    const onSmtp: SmtpHook = (step, session) => (step === 'ehlo' ? '250-fake.test\r\n250-PIPELINING\r\n250 AUTH PLAIN' : refuse(step, session));
    const { outbox } = await setup(onTestFinished, { onSmtp }, ONCE);
    const { id } = await outbox.send(anEmail());
    outbox.start();
    expect((await waitForState(outbox, id, 'failed')).failure).toEqual({ reason, replyCode });
  });

  it.concurrent('blames the attachment', async ({ onTestFinished }) => {
    const { outbox } = await setup(onTestFinished);
    const path = join(tmpdir(), `outbox-${process.pid}-gone.txt`);
    await writeFile(path, 'content');
    const { id } = await outbox.send(anEmail({ attachments: [{ path }] }));
    await rm(path);
    outbox.start();
    expect((await waitForState(outbox, id, 'failed')).failure).toEqual({ reason: 'attachment', replyCode: null });
  });
});

describe('in other states', () => {
  it.concurrent('a queued email has it after an account problem, and none once it was sent', async ({ onTestFinished }) => {
    let refuse = true;
    const { outbox } = await setup(onTestFinished, { onSmtp: (step) => (refuse && step === 'auth' ? '535 5.7.8 Username and Password not accepted' : undefined) });
    const { id } = await outbox.send(anEmail());
    outbox.start();
    await waitFor(() => outbox.paused());
    expect(await outbox.get(id)).toMatchObject({ state: 'queued', failure: { reason: 'other', replyCode: 535 } });
    refuse = false;
    await outbox.resume();
    expect(await waitForState(outbox, id, 'sent')).toMatchObject({ failure: null, error: null });
  });

  it.concurrent('an unknown email has it, first for the lost connection and then for the refused resend', async ({ onTestFinished }) => {
    const options: FakeMailboxOptions = {
      onSmtp: (step, { connection }) => (connection === 1 && step === 'message' ? 'drop' : connection === 2 && step === 'rcpt' ? '550 5.1.1 No such user' : undefined),
    };
    const { outbox } = await setup(onTestFinished, options);
    const { id } = await outbox.send(anEmail());
    outbox.start();
    expect((await waitForState(outbox, id, 'unknown')).failure).toEqual({ reason: 'connection', replyCode: null });
    await outbox.resolve(id, 'resend');
    expect((await waitForState(outbox, id, 'unknown', (e) => e.attempt === 2)).failure).toEqual({ reason: 'recipient', replyCode: 550 });
  });

  it.concurrent('an email whose worker disappeared has "other"', async ({ onTestFinished }) => {
    const { outbox, pool } = await setup(onTestFinished);
    const { id } = await outbox.send(anEmail());
    await pool.query(`UPDATE nodemailer_outbox.emails SET state = 'sending', attempt = 1, lease_until = now(), due_at = NULL`);
    await pool.query(`INSERT INTO nodemailer_outbox.attempts (email_id, attempt) VALUES ($1, 1)`, [id]);
    outbox.start();
    expect((await waitForState(outbox, id, 'unknown')).failure).toEqual({ reason: 'other', replyCode: null });
  });
});
