/** send(): what it saves, what it refuses, and what a repeated key does. */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { anEmail, header, setup, waitForState } from './support/setup.ts';

async function aFile(content = 'file content'): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), 'outbox-'));
  onTestFinished(() => rm(folder, { recursive: true, force: true }));
  const path = join(folder, 'report.txt');
  await writeFile(path, content);
  return path;
}

describe('send()', () => {
  it('only queues, and a worker sends it later', async () => {
    const { outbox, mailbox } = await setup(onTestFinished);
    const queued = await outbox.send(anEmail());
    expect(queued).toMatchObject({ state: 'queued', attempt: 0 });
    expect(mailbox.accepted).toHaveLength(0);

    outbox.start();
    const sent = await waitForState(outbox, queued.id, 'sent');
    expect(sent).toMatchObject({ confirmedBy: 'smtp', attempt: 1, error: null });
    expect(mailbox.accepted).toHaveLength(1);
  });

  it('adds headers for matching, and never the key', async () => {
    const { outbox, mailbox } = await setup(onTestFinished);
    const input = anEmail({ inReplyTo: '<first@example.test>', references: ['<zero@example.test>', '<first@example.test>'] });
    const { id, messageId } = await outbox.send(input);
    outbox.start();
    await waitForState(outbox, id, 'sent');

    const source = mailbox.accepted[0]!;
    expect(header(source, 'Message-ID')).toBe(messageId);
    expect(messageId).toMatch(/^<[0-9a-f-]{36}@example\.test>$/);
    expect(header(source, 'X-Outbox-Id')).toBe(id);
    expect(header(source, 'X-Outbox-Attempt')).toBe('1');
    expect(header(source, 'In-Reply-To')).toBe('<first@example.test>');
    expect(header(source, 'References')).toBe('<zero@example.test> <first@example.test>');
    expect(source).not.toContain(input.key);
  });

  it('is part of your transaction', async () => {
    const { outbox, pool } = await setup(onTestFinished);
    const client = await pool.connect();
    const [undone, kept] = [anEmail(), anEmail()];

    await client.query('BEGIN');
    const { id: undoneId } = await outbox.send(undone, { tx: client });
    expect(await outbox.get(undoneId)).toBeNull(); // not visible to anyone else yet
    await client.query('ROLLBACK');

    await client.query('BEGIN');
    const { id: keptId } = await outbox.send(kept, { tx: client });
    await client.query('COMMIT');
    client.release();

    expect(await outbox.get(undoneId)).toBeNull();
    expect(await outbox.get(keptId)).toMatchObject({ state: 'queued', key: kept.key });
  });

  it('refuses input it cannot send', async () => {
    const { outbox } = await setup(onTestFinished);
    const invalid = (overrides: object) => expect(outbox.send(anEmail(overrides))).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await invalid({ to: 'a@example.test, b@example.test' });
    await invalid({ to: 'Team: a@example.test, b@example.test;' });
    await invalid({ to: 'nobody' });
    await invalid({ key: '' });
    await invalid({ text: undefined });
    await invalid({ html: { path: '/etc/passwd' } });
    await invalid({ attachments: [{ content: 'inline' }] });
    await expect(outbox.send(anEmail({ attachments: [{ path: '/no/such/file' }] }))).rejects.toMatchObject({ code: 'ATTACHMENT_UNREADABLE' });
  });
});

describe('a repeated key', () => {
  it('returns the existing email', async () => {
    const { outbox, mailbox } = await setup(onTestFinished);
    const input = anEmail();
    const first = await outbox.send(input);
    outbox.start();
    await waitForState(outbox, first.id, 'sent');
    expect(await outbox.send(input)).toMatchObject({ id: first.id, state: 'sent' });
    expect(mailbox.accepted).toHaveLength(1);
  });

  it('throws when the content differs, and says what', async () => {
    const { outbox } = await setup(onTestFinished);
    const input = anEmail();
    await outbox.send(input);
    const conflict = outbox.send({ ...input, subject: 'Other', text: 'Other' });
    await expect(conflict).rejects.toMatchObject({ code: 'KEY_CONFLICT', message: expect.stringContaining('subject, text') });
  });

  it('creates one email when used many times at once', async () => {
    const { outbox, pool } = await setup(onTestFinished);
    const input = anEmail();
    const emails = await Promise.all(Array.from({ length: 15 }, () => outbox.send(input)));
    expect(new Set(emails.map((e) => e.id)).size).toBe(1);
    expect((await pool.query('SELECT count(*)::int AS n FROM nodemailer_outbox.emails')).rows[0].n).toBe(1);
  });
});

it('getByKey() finds an email by your own name for it', async () => {
  const { outbox } = await setup(onTestFinished);
  const input = anEmail();
  expect(await outbox.getByKey(input.key)).toBeNull();
  const { id } = await outbox.send(input);
  await outbox.send(anEmail());
  expect(await outbox.getByKey(input.key)).toEqual(await outbox.get(id));
  expect(await outbox.getByKey(input.key.toUpperCase())).toBeNull(); // keys are compared exactly
});

describe('attachments', () => {
  it('stores the path and a fingerprint, and sends the file', async () => {
    const { outbox, mailbox, pool } = await setup(onTestFinished);
    const path = await aFile('file content');
    const { id } = await outbox.send(anEmail({ attachments: [{ path, contentType: 'text/plain' }] }));
    const { rows } = await pool.query('SELECT attachments FROM nodemailer_outbox.emails');
    expect(rows[0].attachments).toEqual([
      { path, filename: 'report.txt', contentType: 'text/plain', cid: null, size: 12, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
    ]);
    outbox.start();
    await waitForState(outbox, id, 'sent');
    expect(mailbox.accepted[0]).toContain('filename=report.txt');
    expect(mailbox.accepted[0]).toContain(Buffer.from('file content').toString('base64'));
  });

  it.each([
    ['is missing', (path: string) => rm(path)],
    ['has changed since the email was queued', (path: string) => writeFile(path, 'other contents')],
    ['has changed since the email was queued', (path: string) => writeFile(path, 'FILE content')], // same size
  ])('fails for good when the file %s', async (reason, change) => {
    const { outbox, mailbox, events } = await setup(onTestFinished);
    const path = await aFile();
    const { id } = await outbox.send(anEmail({ attachments: [{ path }] }));
    await change(path);
    outbox.start();
    const failed = await waitForState(outbox, id, 'failed');
    expect(failed.error).toContain(`${path} ${reason}`);
    expect(failed.retryAt).toBeNull();
    expect(mailbox.smtp.counts.connections).toBe(0);
    await waitForState(outbox, id, 'failed', () => events.some((e) => e.name === 'failed'));
  });

  it('compares content for a repeated key, or only the path once the file is gone', async () => {
    const { outbox } = await setup(onTestFinished);
    const path = await aFile();
    const input = anEmail({ attachments: [{ path }] });
    const { id } = await outbox.send(input);
    expect(await outbox.send(input)).toMatchObject({ id });
    await writeFile(path, 'edited');
    await expect(outbox.send(input)).rejects.toMatchObject({ code: 'KEY_CONFLICT', message: expect.stringContaining('attachments') });
    await rm(path);
    expect(await outbox.send(input)).toMatchObject({ id });
  });
});

it('creates its tables from several processes at once', async () => {
  const { outbox, createWorker } = await setup(onTestFinished);
  await Promise.all([outbox, createWorker(), createWorker(), createWorker()].map((o) => o.migrate()));
});

it.concurrent('old emails can be deleted with the SQL from the README', async ({ onTestFinished }) => {
  const sql = /```sql\n(DELETE [^;]+;)/.exec(await readFile('README.md', 'utf8'))![1]!;
  const { outbox, pool } = await setup(onTestFinished);
  /** Makes an email that was queued so many days ago. */
  const anOldEmail = async (state: string, days: number) => {
    const { id } = await outbox.send(anEmail());
    await pool.query(
      `UPDATE nodemailer_outbox.emails SET state = $2, created_at = now() - $3::int * interval '1 day',
         sent_at = CASE WHEN $2 = 'sent' THEN now() - $3::int * interval '1 day' END WHERE id = $1`,
      [id, state, days],
    );
    await pool.query(`INSERT INTO nodemailer_outbox.attempts (email_id, attempt) VALUES ($1, 1)`, [id]);
    return id;
  };
  const deleted = [await anOldEmail('sent', 91), await anOldEmail('cancelled', 91)];
  const kept = [await anOldEmail('sent', 1), await anOldEmail('cancelled', 1), await anOldEmail('unknown', 91), await anOldEmail('queued', 91)];
  await pool.query(sql);
  for (const id of deleted) expect(await outbox.get(id)).toBeNull();
  for (const id of kept) expect(await outbox.get(id)).not.toBeNull();
});
