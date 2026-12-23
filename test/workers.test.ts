/** Several worker processes at once, while connections drop and workers get killed at random. */
import { expect, it } from 'vitest';
import type { SmtpStep } from './support/fake-smtp.ts';
import { startWorker } from './support/crash.ts';
import type { Worker } from './support/crash.ts';
import { anEmail, header, setup, waitFor } from './support/setup.ts';

const EMAILS = 150;
const WORKERS = 4;
const KILLS = 12;
const OPTIONS = {
  pollMs: 20,
  sendTimeoutMs: 1500,
  leaseMs: 2000,
  concurrency: 3,
  retry: { maxAttempts: 20, baseDelayMs: 20, maxDelayMs: 200 },
  sentChecks: [50, 200, 500, 1000],
};

/** The same "random" numbers in every run, so that a failure can be repeated. */
function randomNumbers(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

it('never sends an email twice, and the database agrees with the server', { timeout: 60_000 }, async ({ onTestFinished }) => {
  const random = randomNumbers(20261223);
  const dropped: Partial<Record<SmtpStep, number>> = {};
  const t = await setup(
    onTestFinished,
    {
      sentDelayMs: 150,
      onSmtp(step) {
        if (random() < 0.02) {
          dropped[step] = (dropped[step] ?? 0) + 1;
          return 'drop';
        }
        if (step === 'mail' && random() < 0.05) return '451 4.3.0 Try again later';
        return undefined;
      },
      onImap: () => (random() < 0.02 ? 'drop' : undefined),
    },
    OPTIONS,
  );
  const ids = (await Promise.all(Array.from({ length: EMAILS }, () => t.outbox.send(anEmail())))).map((e) => e.id);

  const start = () => startWorker({ url: t.url, mailbox: t.mailbox, task: 'send', options: OPTIONS, sharedMailbox: true });
  const workers: Worker[] = Array.from({ length: WORKERS }, start);
  onTestFinished(async () => void (await Promise.all(workers.map((w) => w.kill()))));

  // Kill a worker each time some more emails went out, so the kills hit busy workers.
  for (let kill = 1; kill <= KILLS; kill++) {
    await waitFor(() => t.mailbox.accepted.length >= (kill * EMAILS) / (KILLS + 3), 'more emails to go out', 20_000);
    const victim = Math.floor(random() * WORKERS);
    await workers[victim]!.kill();
    workers[victim] = start();
  }
  // Alerts and checks that a dead worker had taken come back after a while. Skip those waits.
  const settled = async () => {
    await t.pool.query(`UPDATE nodemailer_outbox.emails SET next_check_at = now() WHERE state = 'unknown' AND next_check_at > now() + interval '5 seconds'`);
    const { rows } = await t.pool.query(
      `SELECT count(*)::int AS n FROM nodemailer_outbox.emails WHERE NOT (state = 'sent' OR (state = 'unknown' AND next_check_at IS NULL))`,
    );
    return rows[0].n === 0;
  };
  await waitFor(settled, 'all emails to be settled', 30_000);

  const copies = new Map<string, number>(ids.map((id) => [id, 0]));
  for (const message of t.mailbox.accepted) {
    const id = header(message, 'X-Outbox-Id')!;
    copies.set(id, copies.get(id)! + 1);
  }
  const states = { sent: 0, unknown: 0 };
  for (const id of ids) {
    const { state } = (await t.outbox.get(id))!;
    expect([id, state, copies.get(id)]).toEqual([id, copies.get(id) === 1 ? 'sent' : 'unknown', copies.get(id) === 1 ? 1 : 0]);
    states[state as 'sent' | 'unknown']++;
  }
  expect(Object.values(dropped).reduce((a, b) => a + b, 0)).toBeGreaterThan(5); // the test did hurt
  console.log(`${EMAILS} emails, ${WORKERS} workers, ${KILLS} kills, dropped connections: ${JSON.stringify(dropped)}. Accepted ${t.mailbox.accepted.length}, states ${JSON.stringify(states)}`);
});
