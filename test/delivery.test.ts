/** The worker: what each way of failing does to the email. */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import type { SmtpHook, SmtpStep } from './support/fake-smtp.ts';
import { anEmail, header, pause, setup, waitFor, waitForState } from './support/setup.ts';

/** Does something at one step of the first connection only. */
const once = (step: SmtpStep, action: string): SmtpHook => (name, session) => (session.connection === 1 && name === step ? action : undefined);
const OFFER_STARTTLS = '250-fake.test\r\n250-STARTTLS\r\n250 AUTH PLAIN';

describe('a dropped connection', () => {
  it.concurrent.for(['connect', 'ehlo', 'auth', 'mail', 'rcpt', 'data'] as const)('at "%s" is retried, and one email goes out', async (step, { onTestFinished }) => {
    const { outbox, mailbox } = await setup(onTestFinished, { onSmtp: once(step, 'drop') });
    const { id } = await outbox.send(anEmail());
    outbox.start();
    expect(await waitForState(outbox, id, 'sent')).toMatchObject({ attempt: 2, confirmedBy: 'smtp' });
    expect(mailbox.accepted).toHaveLength(1);
  });

  it.concurrent.for(['body', 'message', 'accepted'] as const)('at "%s" makes it unknown, and it is not retried', async (step, { onTestFinished }) => {
    const { outbox, mailbox } = await setup(onTestFinished, { onSmtp: once(step, 'drop'), sentDelayMs: 60_000 });
    const { id } = await outbox.send(anEmail());
    outbox.start();
    await waitForState(outbox, id, 'unknown');
    await pause(300); // longer than all retry delays
    expect(await outbox.get(id)).toMatchObject({ state: 'unknown', attempt: 1 });
    expect(mailbox.smtp.counts.connections).toBe(1);
    expect(mailbox.accepted).toHaveLength(step === 'accepted' ? 1 : 0);
  });
});

describe('a reply', () => {
  it.concurrent.for([
    ['rcpt', '450 4.2.1 Try later'],
    ['message', '451 4.3.0 Try later'],
    ['message', '421 4.3.0 Temporary System Problem'],
  ] as const)('that is temporary, at "%s", is retried: %s', async ([step, reply], { onTestFinished }) => {
    const { outbox, mailbox } = await setup(onTestFinished, { onSmtp: once(step, reply) });
    const { id } = await outbox.send(anEmail());
    outbox.start();
    expect(await waitForState(outbox, id, 'sent')).toMatchObject({ attempt: 2 });
    expect(mailbox.accepted).toHaveLength(1);
  });

  it.concurrent('that is permanent fails the email once, and tells the owner', async ({ onTestFinished }) => {
    const { outbox, mailbox, events } = await setup(onTestFinished, { onSmtp: once('rcpt', '550 5.1.1 No such user') });
    const { id } = await outbox.send(anEmail());
    outbox.start();
    const event = await waitFor(() => events.find((e) => e.name === 'failed'));
    expect(event.args[0]).toMatchObject({ id, state: 'failed', retryAt: null, error: expect.stringContaining('No such user') });
    expect(mailbox.smtp.counts.connections).toBe(1);

    // The owner fixed the cause.
    await outbox.retry(id);
    expect(await waitForState(outbox, id, 'sent')).toMatchObject({ attempt: 2 });
    await expect(outbox.retry(id)).rejects.toMatchObject({ code: 'WRONG_STATE' });
  });

  it.concurrent('that never comes ends in unknown after the time limit', async ({ onTestFinished }) => {
    const { outbox } = await setup(onTestFinished, { onSmtp: (step) => (step === 'accepted' ? new Promise(() => {}) : undefined), sentDelayMs: 60_000 }, { sendTimeoutMs: 2000 });
    const { id } = await outbox.send(anEmail());
    outbox.start();
    expect((await waitForState(outbox, id, 'unknown')).error).toContain('timed out');
  });
});

it.concurrent('gives up after the maximum number of attempts', async ({ onTestFinished }) => {
  const { outbox, mailbox, events } = await setup(onTestFinished, { onSmtp: (step) => (step === 'mail' ? '451 Not now' : undefined) });
  const { id } = await outbox.send(anEmail());
  outbox.start();
  await waitFor(() => events.find((e) => e.name === 'failed'));
  expect(await outbox.get(id)).toMatchObject({ state: 'failed', attempt: 4, retryAt: null });
  expect(mailbox.smtp.counts.connections).toBe(4);
});

describe('an account problem', () => {
  it.concurrent.for([
    ['login', 'auth', '535 5.7.8 Username and Password not accepted'],
    ['limit', 'message', '550 5.4.5 Daily user sending limit exceeded'],
    // Before the login, a refusal is about the connection and would hit every email.
    ['blocked', 'connect', '554 5.7.1 Service unavailable; client host blocked'],
    ['blocked', 'connect', '503 5.7.0 Not now, not ever'],
    ['blocked', 'ehlo', '550 5.7.1 Access denied, bad host name'],
    ['blocked', 'starttls', '554 5.7.3 Unable to initialize security subsystem'],
  ] as const)('(%s, at "%s") pauses all workers until resume(): %s', async ([reason, step, reply], { onTestFinished }) => {
    let broken = true;
    const onSmtp: SmtpHook = (name) => {
      if (!broken) return undefined;
      if (name === 'ehlo' && step === 'starttls') return OFFER_STARTTLS;
      return name === step ? reply : undefined;
    };
    const { outbox, mailbox, events, createWorker } = await setup(onTestFinished, { onSmtp });
    const ids = (await Promise.all([1, 2, 3].map(() => outbox.send(anEmail())))).map((e) => e.id);
    outbox.start();
    const event = await waitFor(() => events.find((e) => e.name === 'paused'));
    expect(event.args[0]).toMatchObject({ reason, detail: expect.stringContaining(reply), since: expect.any(Date) });

    // It holds for other workers and after a restart, and no email is lost or marked failed.
    await outbox.stop();
    const restarted = createWorker();
    restarted.start();
    await pause(200);
    expect(mailbox.smtp.counts.connections).toBe(1);
    expect(await restarted.paused()).toMatchObject({ reason });
    for (const id of ids) expect(await restarted.get(id)).toMatchObject({ state: 'queued' });

    broken = false;
    await restarted.resume();
    for (const id of ids) await waitForState(restarted, id, 'sent');
    expect(mailbox.accepted).toHaveLength(3);
    expect(await restarted.paused()).toBeNull();
    expect(events.filter((e) => e.name === 'paused')).toHaveLength(1);
    expect(events.filter((e) => e.name === 'failed')).toHaveLength(0);
  });

  it.concurrent('is also seen when the server refuses EHLO and hangs up', async ({ onTestFinished }) => {
    // Nodemailer then tries HELO, so its error is only about the lost connection.
    let greetings = 0;
    const { outbox } = await setup(onTestFinished, {
      onSmtp: (name) => (name !== 'ehlo' ? undefined : ++greetings === 1 ? '554 5.7.1 Client host blocked' : 'drop'),
    });
    const { id } = await outbox.send(anEmail());
    outbox.start();
    expect(await waitFor(() => outbox.paused())).toMatchObject({ reason: 'blocked', detail: expect.stringContaining('Client host blocked') });
    expect(await outbox.get(id)).toMatchObject({ state: 'queued', attempt: 1 });
  });

  it.concurrent('is not a temporary refusal of the connection, which is retried', async ({ onTestFinished }) => {
    const { outbox } = await setup(onTestFinished, { onSmtp: once('connect', '421 4.7.0 Too many connections') });
    const { id } = await outbox.send(anEmail());
    outbox.start();
    expect(await waitForState(outbox, id, 'sent')).toMatchObject({ attempt: 2 });
    expect(await outbox.paused()).toBeNull();
  });

  it.concurrent.for(['mail', 'rcpt'] as const)('is not a refused address, at "%s": the other emails still go out', async (step, { onTestFinished }) => {
    const { outbox, mailbox, events } = await setup(onTestFinished, { onSmtp: once(step, '554 5.7.1 Address rejected') });
    const bad = await outbox.send(anEmail());
    const good = [await outbox.send(anEmail()), await outbox.send(anEmail())];
    outbox.start();
    for (const { id } of good) await waitForState(outbox, id, 'sent');
    expect(await outbox.get(bad.id)).toMatchObject({ state: 'failed', attempt: 1, retryAt: null });
    expect(mailbox.accepted).toHaveLength(2);
    expect(events.filter((e) => e.name === 'paused')).toHaveLength(0);
  });
});

it.concurrent('an expired lease becomes unknown, never queued', async ({ onTestFinished }) => {
  const { outbox, mailbox, pool } = await setup(onTestFinished);
  const { id } = await outbox.send(anEmail());
  // What a worker leaves behind when it dies right after claiming.
  await pool.query(`UPDATE nodemailer_outbox.emails SET state = 'sending', attempt = 1, lease_until = now() - interval '1 second', due_at = NULL`);
  await pool.query(`INSERT INTO nodemailer_outbox.attempts (email_id, attempt) VALUES ($1, 1)`, [id]);
  outbox.start();
  await waitForState(outbox, id, 'unknown');
  await pause(200);
  expect((await outbox.get(id))!.state).toBe('unknown');
  expect(mailbox.smtp.counts.connections).toBe(0);
});

it.concurrent('many workers send every email exactly once', async ({ onTestFinished }) => {
  const { outbox, mailbox, createWorker } = await setup(onTestFinished, {}, { concurrency: 4 });
  const ids = (await Promise.all(Array.from({ length: 60 }, () => outbox.send(anEmail())))).map((e) => e.id);
  for (const worker of [outbox, createWorker(), createWorker(), createWorker()]) worker.start();
  for (const id of ids) await waitForState(outbox, id, 'sent');
  expect(mailbox.accepted.map((s) => header(s, 'X-Outbox-Id')).sort()).toEqual([...ids].sort());
});

it.concurrent('repeats an event until its handler succeeds', async ({ onTestFinished }) => {
  const { outbox, pool } = await setup(onTestFinished, { onSmtp: once('rcpt', '550 5.1.1 No such user') });
  let calls = 0;
  outbox.on('failed', async () => {
    if (++calls === 1) throw new Error('Slack is down');
  });
  await outbox.send(anEmail());
  outbox.start();
  await waitFor(() => calls === 1);
  await pool.query(`UPDATE nodemailer_outbox.alerts SET due_at = now()`); // skip the 5 second wait
  await waitFor(async () => (await pool.query('SELECT 1 FROM nodemailer_outbox.alerts WHERE handled_at IS NOT NULL')).rows.length === 1);
  await pause(100);
  expect(calls).toBe(2);
});

it.concurrent('stop() waits for the email being sent', async ({ onTestFinished }) => {
  const { outbox, mailbox } = await setup(onTestFinished, { onSmtp: (step) => (step === 'accepted' ? pause(200) : undefined) });
  const { id } = await outbox.send(anEmail());
  outbox.start();
  await waitFor(() => mailbox.accepted.length === 1);
  await outbox.stop();
  expect(await outbox.get(id)).toMatchObject({ state: 'sent' });
});

describe('OAuth2', () => {
  it.concurrent('asks your function for a token, and for a new one when it is refused', async ({ onTestFinished }) => {
    const asked: boolean[] = [];
    const { mailbox, createWorker } = await setup(onTestFinished, { accessToken: () => 'fresh' });
    const worker = createWorker({
      transport: {
        host: '127.0.0.1',
        port: mailbox.smtpPort,
        secure: false,
        auth: { type: 'OAuth2', user: 'owner@example.test', accessToken: (renew) => (asked.push(renew), renew ? 'fresh' : 'stale') },
      },
    });
    const email = await worker.send(anEmail());
    worker.start();
    expect(await waitForState(worker, email.id, 'sent')).toMatchObject({ attempt: 1 });
    expect(asked).toEqual([false, true]);
  });

  it.concurrent('gets a token with a refresh token, and pauses when that was revoked', async ({ onTestFinished }) => {
    let revoked = false;
    const tokenServer = http.createServer((_req, res) => {
      res.end(JSON.stringify(revoked ? { error: 'invalid_grant', error_description: 'Token has been revoked' } : { access_token: 'fresh', expires_in: 3600 }));
    });
    await new Promise<void>((resolve) => tokenServer.listen(0, '127.0.0.1', resolve));
    onTestFinished(() => void tokenServer.close());
    const accessUrl = `http://127.0.0.1:${(tokenServer.address() as AddressInfo).port}/token`;

    const { mailbox, createWorker } = await setup(onTestFinished, { accessToken: () => 'fresh' });
    const start = () => {
      const worker = createWorker({
        transport: {
          host: '127.0.0.1',
          port: mailbox.smtpPort,
          secure: false,
          auth: { type: 'OAuth2', user: 'owner@example.test', clientId: 'id', clientSecret: 'secret', refreshToken: 'refresh', accessUrl },
        },
      });
      worker.start();
      return worker;
    };
    const worker = start();
    const first = await worker.send(anEmail());
    await waitForState(worker, first.id, 'sent');
    await worker.stop();

    revoked = true;
    const later = start(); // a new process has no token yet
    const second = await later.send(anEmail());
    const info = await waitFor(() => later.paused());
    expect(info).toMatchObject({ reason: 'login', detail: expect.stringContaining('revoked') });
    expect(await later.get(second.id)).toMatchObject({ state: 'queued' });
  });
});

it.concurrent('"sending" is committed before the SMTP connection opens', async ({ onTestFinished }) => {
  const seen: unknown[] = [];
  const t = await setup(onTestFinished, {
    onSmtp: async (step) => {
      // Another database connection sees only what is committed.
      if (step === 'connect') seen.push((await t.pool.query('SELECT state, attempt, lease_until > now() AS leased FROM nodemailer_outbox.emails')).rows[0]);
      return undefined;
    },
  });
  const { id } = await t.outbox.send(anEmail());
  t.outbox.start();
  await waitForState(t.outbox, id, 'sent');
  expect(seen).toEqual([{ state: 'sending', attempt: 1, leased: true }]);
});
