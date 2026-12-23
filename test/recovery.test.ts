/** What happens to emails with an unclear result: Sent checks, the owner's decision, resends. */
import { describe, expect, it } from 'vitest';
import type { SmtpHook, SmtpStep } from './support/fake-smtp.ts';
import type { FakeMailboxOptions } from './support/fake-mailbox.ts';
import { anEmail, header, pause, setup, waitFor, waitForState } from './support/setup.ts';
import type { TestSetup } from './support/setup.ts';

/** Drops the first connection at one step. "accepted" means it was sent but nobody told us. */
const dropFirst = (step: SmtpStep): SmtpHook => (name, session) => (session.connection === 1 && name === step ? 'drop' : undefined);
const HIDDEN = 60_000; // the Sent copy shows up long after the test

async function anUnknownEmail(t: TestSetup) {
  const { id } = await t.outbox.send(anEmail());
  t.outbox.start();
  await waitForState(t.outbox, id, 'unknown');
  return id;
}
const eventsNamed = (t: TestSetup, name: string) => t.events.filter((e) => e.name === name);

describe('an email that did go out', () => {
  it.concurrent.for<[string, FakeMailboxOptions]>([
    ['by its Message-ID', {}],
    ['by X-Outbox-Id, when the provider replaced the Message-ID', { rewrite: (s) => s.replace(/^Message-ID:.*$/im, 'Message-ID: <new@provider.test>') }],
    ['when header names come back in other case', { rewrite: (s) => s.replace('X-Outbox-Id', 'X-Outbox-ID').replace(/^Message-ID:.*$/im, 'Message-ID: <new@provider.test>') }],
    ['one by one, when the server cannot search custom headers', {
      searchableHeaders: ['message-id'],
      rewrite: (s) => s.replace(/^Message-ID:.*$/im, 'Message-ID: <new@provider.test>'),
    }],
    ['one by one, when the server refuses all searches', { refuseSearch: true }],
    ['when the copy is late', { sentDelayMs: 250 }],
  ])('is found %s', async ([, options], { onTestFinished }) => {
    const t = await setup(onTestFinished, { ...options, onSmtp: dropFirst('accepted') }, { sentChecks: [40, 200, 1000, 5000] });
    const { id } = await t.outbox.send(anEmail());
    t.outbox.start();
    expect(await waitForState(t.outbox, id, 'sent')).toMatchObject({ confirmedBy: 'sent-folder', attempt: 1, sentCheck: { result: 'found' } });
    expect(t.mailbox.accepted).toHaveLength(1);
    expect(eventsNamed(t, 'unknown')).toHaveLength(0);
  });
});

describe('an email that is not in Sent', () => {
  it.concurrent('stays unknown, and the owner hears about it once, after the last check', async ({ onTestFinished }) => {
    const t = await setup(onTestFinished, { onSmtp: dropFirst('message') });
    const id = await anUnknownEmail(t);
    const event = await waitFor(() => eventsNamed(t, 'unknown')[0]);
    expect(event.args[0]).toMatchObject({ id, state: 'unknown', sentCheck: { result: 'not-found', error: null } });
    const { rows } = await t.pool.query('SELECT checks_done, next_check_at FROM nodemailer_outbox.emails');
    expect(rows[0]).toEqual({ checks_done: 4, next_check_at: null });
    await pause(300);
    expect(eventsNamed(t, 'unknown')).toHaveLength(1);
    expect(await t.outbox.get(id)).toMatchObject({ state: 'unknown', attempt: 1 });
    expect(t.mailbox.smtp.counts.connections).toBe(1);
  });

  it.concurrent('can be closed by the owner', async ({ onTestFinished }) => {
    const t = await setup(onTestFinished, { onSmtp: dropFirst('accepted'), sentDelayMs: HIDDEN });
    const id = await anUnknownEmail(t);
    expect(await t.outbox.resolve(id, 'sent')).toMatchObject({ state: 'sent', confirmedBy: 'owner' });
    await expect(t.outbox.resolve(id, 'resend')).rejects.toMatchObject({ code: 'WRONG_STATE' });
    await pause(500);
    expect(eventsNamed(t, 'unknown')).toHaveLength(0);
    expect(t.mailbox.accepted).toHaveLength(1);
  });

  it.concurrent('is sent again only when the owner says so', async ({ onTestFinished }) => {
    const t = await setup(onTestFinished, { onSmtp: dropFirst('message') });
    const id = await anUnknownEmail(t);
    const before = (await t.outbox.get(id))!;
    await waitFor(() => eventsNamed(t, 'unknown')[0]);
    expect(await t.outbox.resolve(id, 'resend')).toMatchObject({ state: 'queued' });
    expect(await waitForState(t.outbox, id, 'sent')).toMatchObject({ attempt: 2, messageId: before.messageId });
    expect(t.mailbox.accepted).toHaveLength(1);
    expect(header(t.mailbox.accepted[0]!, 'X-Outbox-Attempt')).toBe('2');
    await pause(600); // the extra checks after a resend find one copy, which is no duplicate
    expect(eventsNamed(t, 'duplicate')).toHaveLength(0);
  });
});

describe('IMAP problems', () => {
  it.concurrent('are not "not found", and the email is found once IMAP is back', async ({ onTestFinished }) => {
    let broken = true;
    const t = await setup(onTestFinished, { onSmtp: dropFirst('accepted'), onImap: () => (broken ? 'drop' : undefined) });
    const id = await anUnknownEmail(t);
    // The owner is told when the schedule is over, and that nobody could look.
    const event = await waitFor(() => eventsNamed(t, 'unknown')[0]);
    expect(event.args[0].sentCheck).toMatchObject({ result: 'error', error: expect.any(String) });
    expect((await t.pool.query('SELECT checks_done FROM nodemailer_outbox.emails')).rows[0].checks_done).toBe(0);
    expect(t.errors.some((e) => e.message.startsWith('Could not check the Sent folder'))).toBe(true);
    broken = false;
    expect(await waitForState(t.outbox, id, 'sent')).toMatchObject({ confirmedBy: 'sent-folder' });
  });

  it.concurrent.for(['LOGIN', 'LIST', 'EXAMINE', 'UID SEARCH', 'UID FETCH'])('during %s are reported as errors', async (command, { onTestFinished }) => {
    const t = await setup(onTestFinished, { onSmtp: dropFirst('accepted'), onImap: (name) => (name === command ? 'drop' : undefined) });
    const id = await anUnknownEmail(t);
    await waitForState(t.outbox, id, 'unknown', (e) => e.sentCheck?.result === 'error');
    await pause(500);
    expect((await t.outbox.get(id))!.sentCheck!.result).toBe('error');
  });

  it.concurrent('block a resend, unless the owner insists', async ({ onTestFinished }) => {
    const t = await setup(onTestFinished, { onSmtp: dropFirst('message'), onImap: () => 'drop' });
    const id = await anUnknownEmail(t);
    await expect(t.outbox.resolve(id, 'resend')).rejects.toMatchObject({ code: 'SENT_CHECK_FAILED' });
    expect((await t.outbox.get(id))!.state).toBe('unknown');
    await t.outbox.resolve(id, 'resend', { skipSentCheck: true });
    await waitForState(t.outbox, id, 'sent');
    expect(t.mailbox.accepted).toHaveLength(1);
  });

  it.concurrent('a missing Sent flag is an error until the folder is named', async ({ onTestFinished }) => {
    const t = await setup(onTestFinished, { onSmtp: dropFirst('accepted'), hideSentFlag: true });
    const id = await anUnknownEmail(t);
    const email = await waitForState(t.outbox, id, 'unknown', (e) => e.sentCheck !== null);
    expect(email.sentCheck).toMatchObject({ result: 'error', error: expect.stringContaining('imap.sentFolder') });
    await t.outbox.stop();
    const { auth, ...rest } = { host: '127.0.0.1', port: t.mailbox.imapPort, secure: false, auth: { user: 'owner@example.test', pass: 'fake-password' } };
    t.createWorker({ imap: { ...rest, auth, sentFolder: '[Gmail]/Gesendet' } }).start();
    await waitForState(t.outbox, id, 'sent');
  });

  it.concurrent('OAuth2 renews an old token', async ({ onTestFinished }) => {
    const t = await setup(onTestFinished, { onSmtp: dropFirst('accepted'), accessToken: () => 'fresh' });
    const worker = t.createWorker({
      imap: {
        host: '127.0.0.1',
        port: t.mailbox.imapPort,
        secure: false,
        auth: { type: 'OAuth2', user: 'owner@example.test', accessToken: async (renew) => (renew ? 'fresh' : 'stale') },
      },
    });
    const { id } = await worker.send(anEmail());
    worker.start();
    expect(await waitForState(worker, id, 'sent')).toMatchObject({ confirmedBy: 'sent-folder' });
  });
});

describe('a resend', () => {
  it.concurrent('is cancelled if the email turns up in the last check', async ({ onTestFinished }) => {
    const t = await setup(onTestFinished, { onSmtp: dropFirst('accepted') }, { sentChecks: [HIDDEN] });
    const id = await anUnknownEmail(t);
    expect(await t.outbox.resolve(id, 'resend')).toMatchObject({ state: 'sent', confirmedBy: 'sent-folder' });
    await pause(200);
    expect(t.mailbox.accepted).toHaveLength(1);
  });

  it.concurrent('that crosses with a late copy is reported as a duplicate, with both attempts', async ({ onTestFinished }) => {
    const { promise: sentAfter, resolve: showInSent } = Promise.withResolvers<void>();
    const t = await setup(onTestFinished, { onSmtp: dropFirst('accepted'), sentAfter }, { sentChecks: [40, 200, 1000, 5000] });
    const id = await anUnknownEmail(t);
    await t.outbox.resolve(id, 'resend'); // the first copy is not visible yet
    showInSent();
    const event = await waitFor(() => eventsNamed(t, 'duplicate')[0]);
    expect(event.args).toEqual([expect.objectContaining({ id, state: 'sent' }), { copies: 2, attempts: [1, 2] }]);
    expect(t.mailbox.accepted).toHaveLength(2);
    await pause(300);
    expect(eventsNamed(t, 'duplicate')).toHaveLength(1);
  });

  it.concurrent('is refused while the old attempt could still be running', async ({ onTestFinished }) => {
    const t = await setup(onTestFinished, {}, { sentChecks: [HIDDEN], sendTimeoutMs: 3000 });
    const { id } = await t.outbox.send(anEmail());
    const crashed = (ago: string) =>
      t.pool.query(`UPDATE nodemailer_outbox.emails SET state = 'sending', attempt = 1, due_at = NULL, lease_until = now() - $1::interval`, [ago]);
    await crashed('0 seconds');
    await t.pool.query(`INSERT INTO nodemailer_outbox.attempts (email_id, attempt) VALUES ($1, 1)`, [id]);
    t.outbox.start();
    await waitForState(t.outbox, id, 'unknown');
    await expect(t.outbox.resolve(id, 'resend')).rejects.toMatchObject({ code: 'ATTEMPT_MAY_BE_RUNNING' });
    await waitFor(() => t.outbox.resolve(id, 'resend').catch(() => null), 'the old attempt to be over');
    await waitForState(t.outbox, id, 'sent');
    expect(t.mailbox.accepted).toHaveLength(1);
  });

  it.concurrent('asked for twice at once happens once', async ({ onTestFinished }) => {
    const t = await setup(onTestFinished, { onSmtp: dropFirst('message') }, { sentChecks: [HIDDEN] });
    const id = await anUnknownEmail(t);
    const results = await Promise.allSettled([t.outbox.resolve(id, 'resend'), t.outbox.resolve(id, 'resend')]);
    // The other call is refused, or learns that the email was sent in the meantime.
    expect(results.filter((r) => r.status === 'fulfilled' && r.value.state === 'queued')).toHaveLength(1);
    await waitForState(t.outbox, id, 'sent');
    expect(t.mailbox.accepted).toHaveLength(1);
  });
});

/** The first attempt was unclear, so refusing the second one doesn't prove that nothing was accepted. */
describe('a resend that is refused', () => {
  const refusals: [string, SmtpStep, string, string | null][] = [
    ['temporary', 'rcpt', '450 4.2.1 Try later', null],
    ['permanent', 'rcpt', '550 5.1.1 No such user', null],
    ['login', 'auth', '535 5.7.8 Username and Password not accepted', 'login'],
    ['connection', 'connect', '554 5.7.1 Client host blocked', 'blocked'],
  ];
  /** The first connection breaks at `first`, the second one gets `reply`, later ones work. */
  const hook = (first: SmtpStep, step: SmtpStep, reply: string): SmtpHook => (name, { connection }) => {
    if (connection === 1 && name === first) return 'drop';
    return connection === 2 && name === step ? reply : undefined;
  };

  it.concurrent.for(refusals)('(%s) goes back to the owner, and is never retried by itself', async ([, step, reply, pauseReason], { onTestFinished }) => {
    const t = await setup(onTestFinished, { onSmtp: hook('message', step, reply) });
    const id = await anUnknownEmail(t);
    await waitFor(() => eventsNamed(t, 'unknown')[0]);
    await t.outbox.resolve(id, 'resend');

    // The checks start again, and then the owner is asked again.
    const event = await waitFor(() => eventsNamed(t, 'unknown')[1], 'a second "unknown" event');
    expect(event.args[0]).toMatchObject({ id, state: 'unknown', attempt: 2, retryAt: null, sentCheck: { result: 'not-found' } });
    expect(event.args[0].error).toContain(reply);
    expect((await t.pool.query('SELECT checks_done FROM nodemailer_outbox.emails')).rows[0].checks_done).toBe(4);
    await expect(t.outbox.retry(id)).rejects.toMatchObject({ code: 'WRONG_STATE' });

    expect((await t.outbox.paused())?.reason ?? null).toBe(pauseReason);
    if (pauseReason) await t.outbox.resume();
    await pause(300); // longer than all retry delays
    expect(await t.outbox.get(id)).toMatchObject({ state: 'unknown', attempt: 2 });
    expect(t.mailbox.smtp.counts.connections).toBe(2);
    expect(eventsNamed(t, 'failed')).toHaveLength(0);
    expect(eventsNamed(t, 'unknown')).toHaveLength(2);

    // Only the owner can send it again.
    await t.outbox.resolve(id, 'resend');
    expect(await waitForState(t.outbox, id, 'sent')).toMatchObject({ attempt: 3, confirmedBy: 'smtp' });
    expect(t.mailbox.accepted).toHaveLength(1);
  });

  it.concurrent.for(refusals)('(%s) still finds a first copy that appears late in Sent', async ([, step, reply], { onTestFinished }) => {
    const { promise: sentAfter, resolve: showInSent } = Promise.withResolvers<void>();
    const t = await setup(onTestFinished, { onSmtp: hook('accepted', step, reply), sentAfter }, { sentChecks: [40, 200, 1000, 5000] });
    const id = await anUnknownEmail(t);
    expect(await t.outbox.resolve(id, 'resend')).toMatchObject({ state: 'queued' }); // the first copy is not visible yet
    showInSent();
    expect(await waitForState(t.outbox, id, 'sent')).toMatchObject({ attempt: 2, confirmedBy: 'sent-folder' });
    await pause(300);
    expect(t.mailbox.accepted).toHaveLength(1);
    expect(t.mailbox.smtp.counts.connections).toBe(2);
    for (const name of ['failed', 'unknown', 'duplicate']) expect(eventsNamed(t, name)).toHaveLength(0);
  });

  it.concurrent('stays with the owner however often it is refused', async ({ onTestFinished }) => {
    // The attempt right before the last one was clearly refused. The first one still counts.
    const t = await setup(onTestFinished, {
      onSmtp: (name, { connection }) => (connection === 1 ? (name === 'message' ? 'drop' : undefined) : name === 'rcpt' ? '550 5.1.1 No such user' : undefined),
    });
    const id = await anUnknownEmail(t);
    for (const attempt of [2, 3]) {
      await t.outbox.resolve(id, 'resend');
      await waitForState(t.outbox, id, 'unknown', (e) => e.attempt === attempt);
    }
    expect(eventsNamed(t, 'failed')).toHaveLength(0);
  });
});

it.concurrent('a slow worker that reports after its lease ran out still counts', async ({ onTestFinished }) => {
  // Another worker declares the email unknown while the first one waits for the reply.
  const t = await setup(onTestFinished, { onSmtp: (step) => (step === 'accepted' ? pause(500) : undefined), sentDelayMs: HIDDEN });
  const { id } = await t.outbox.send(anEmail());
  t.outbox.start();
  await waitFor(() => t.mailbox.accepted.length === 1);
  await t.pool.query(`UPDATE nodemailer_outbox.emails SET lease_until = now()`);
  await waitForState(t.outbox, id, 'unknown');
  expect(await waitForState(t.outbox, id, 'sent')).toMatchObject({ confirmedBy: 'smtp', attempt: 1 });
});
