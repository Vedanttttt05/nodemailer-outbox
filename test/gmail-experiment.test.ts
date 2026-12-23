/**
 * Checks the experiment script against a fake provider, so that a surprising Gmail result can be
 * trusted to come from Gmail and not from a bug in the script. No real email is sent.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it, onTestFinished } from 'vitest';
import { formatReport, redact, runExperiment } from '../scripts/lib/experiment.ts';
import type { ExperimentOptions } from '../scripts/lib/experiment.ts';
import { FAKE_AUTH, startFakeMailbox } from './support/fake-mailbox.ts';
import type { FakeMailboxOptions } from './support/fake-mailbox.ts';

async function setup(mailboxOptions: FakeMailboxOptions = {}, overrides: Partial<ExperimentOptions> = {}) {
  const mailbox = await startFakeMailbox(mailboxOptions);
  onTestFinished(() => mailbox.close());
  const options: ExperimentOptions = {
    smtp: { host: '127.0.0.1', port: mailbox.smtpPort, secure: false, auth: FAKE_AUTH },
    imap: { host: '127.0.0.1', port: mailbox.imapPort, secure: false, auth: FAKE_AUTH },
    from: FAKE_AUTH.user,
    to: 'recipient@example.test',
    count: 4,
    duplicateTest: false,
    pollMs: 20,
    maxWaitMs: 3000,
    ...overrides,
  };
  return { mailbox, options };
}

describe('gmail experiment', () => {
  it('reports headers that survive', async () => {
    const { mailbox, options } = await setup();
    const result = await runExperiment(options);

    expect(mailbox.accepted).toHaveLength(4);
    expect(result.imapError).toBeNull();
    expect(result.sentFolder).toBe('[Gmail]/Gesendet');
    for (const sample of result.samples) {
      expect(sample.copies).toHaveLength(1);
      expect(sample.copies[0]).toMatchObject({ messageId: sample.messageId, outboxId: sample.outboxId });
      expect(sample.searches).toEqual({ headerMessageId: 'exact', headerOutboxId: 'exact', gmailRfc822msgid: 'exact' });
    }
    expect(result.controls).toEqual({ headerMessageId: 'nothing', headerOutboxId: 'nothing', gmailRfc822msgid: 'nothing' });
  });

  it('notices a replaced Message-ID and a header that cannot be searched', async () => {
    const { options } = await setup(
      {
        searchableHeaders: ['message-id'],
        rewrite: (source) => source.replace(/^Message-ID: *(<.*>)/im, 'Message-ID: <new@provider.test>\r\nX-Google-Original-Message-ID: $1'),
      },
      { maxWaitMs: 300 },
    );
    const result = await runExperiment(options);

    for (const sample of result.samples) {
      expect(sample.copies[0]).toMatchObject({
        messageId: '<new@provider.test>',
        googleOriginalMessageId: sample.messageId,
        outboxId: sample.outboxId,
      });
      expect(sample.searchFoundAt).toBeNull();
      expect(sample.searches).toMatchObject({ headerMessageId: 'nothing', headerOutboxId: 'nothing' });
    }
    expect(formatReport(result)).toContain('0 of 2  (2 moved to X-Google-Original-Message-ID)');
  });

  it('measures how long the Sent copy takes', async () => {
    const { options } = await setup({ sentDelayMs: 400 });
    const result = await runExperiment(options);

    for (const sample of result.samples) {
      const latency = sample.copies[0]!.seenAt - sample.acceptedAt!;
      // The lower bound is what matters. The upper one is loose because CI machines can stall.
      expect(latency).toBeGreaterThanOrEqual(350);
      expect(latency).toBeLessThan(2000);
    }
  });

  it('says "not seen yet", never "not sent", when the copy is late', async () => {
    const { mailbox, options } = await setup({ sentDelayMs: 60_000 }, { maxWaitMs: 200 });
    const report = formatReport(await runExperiment(options));

    expect(mailbox.accepted).toHaveLength(4);
    expect(report).toMatch(/Accepted by the SMTP server: +4 of 4/);
    expect(report).toContain('4 not seen within 0.2s. They may still appear later.');
  });

  it('keeps a refused search apart from "nothing found"', async () => {
    const { options } = await setup({ refuseSearch: true }, { maxWaitMs: 300 });
    const result = await runExperiment(options);

    expect(result.samples.every((s) => s.searches.headerMessageId === 'refused')).toBe(true);
    expect(result.controls.headerMessageId).toBe('refused');
  });

  it('reports a broken IMAP connection and stops sending', async () => {
    // Each email takes longer than a look at Sent. A fast computer could send all 20 before the script notices.
    const onSmtp = async (step: string) => (step === 'mail' ? sleep(50) : undefined);
    const { mailbox, options } = await setup({ dropImapAfter: 1, sentDelayMs: 60_000, onSmtp }, { count: 20 });
    const result = await runExperiment(options);

    expect(result.imapError).not.toBeNull();
    expect(mailbox.accepted.length).toBeLessThan(20);
    expect(formatReport(result)).toContain('IMAP FAILED DURING THE RUN');
  });

  it('refuses to guess the Sent folder by name, before sending anything', async () => {
    const { mailbox, options } = await setup({ hideSentFlag: true });

    await expect(runExperiment(options)).rejects.toThrow('\\Sent flag');
    expect(mailbox.accepted).toHaveLength(0);
  });

  it('sends a pair with shared IDs only when asked', async () => {
    const { mailbox, options } = await setup({}, { duplicateTest: true });
    const result = await runExperiment(options);
    const pair = result.samples.filter((s) => s.kind === 'duplicate-pair');

    expect(mailbox.accepted).toHaveLength(6);
    expect(pair).toHaveLength(2);
    expect(pair[0]!.messageId).toBe(pair[1]!.messageId);
    expect(pair[0]!.searches.headerMessageId).toBe('exact'); // "exact" here means it returned both
    expect(formatReport(result)).toContain('2 emails with the same IDs were accepted, 2 seen in Sent');
  });

  it('keeps addresses and the password out of the shared results', async () => {
    const { options } = await setup();
    const secrets = [FAKE_AUTH.user, options.to, FAKE_AUTH.pass];
    const result = await runExperiment(options);
    result.samples[0]!.smtpResponse = `250 OK for ${options.to}`;
    const shared = JSON.stringify(redact(result, secrets));

    for (const secret of secrets) expect(shared).not.toContain(secret);
  });
});
