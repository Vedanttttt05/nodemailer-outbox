/** Runs examples/shop.mjs as it is, against the fake mailbox. */
import { spawn } from 'node:child_process';
import { expect, it } from 'vitest';
import { FAKE_AUTH } from './support/fake-mailbox.ts';
import { header, setup, waitFor } from './support/setup.ts';

it('the example shop saves an order and sends its email', async ({ onTestFinished }) => {
  let connections = 0;
  const t = await setup(onTestFinished, { onSmtp: (step) => (step === 'accepted' && ++connections === 1 ? 'drop' : undefined) });
  const shop = spawn(process.execPath, ['examples/shop.mjs'], {
    env: {
      PATH: process.env.PATH,
      PORT: '0',
      DATABASE_URL: t.url,
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(t.mailbox.smtpPort),
      IMAP_HOST: '127.0.0.1',
      IMAP_PORT: String(t.mailbox.imapPort),
      GMAIL_USER: FAKE_AUTH.user,
      GMAIL_APP_PASSWORD: FAKE_AUTH.pass,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  onTestFinished(async () => void shop.kill('SIGKILL'));
  let output = '';
  shop.stdout.on('data', (chunk) => (output += chunk));
  const url = await waitFor(() => /http:\S+/.exec(output)?.[0], 'the shop to open');

  const response = await fetch(`${url}/orders`, { method: 'POST', body: JSON.stringify({ email: 'customer@example.test', item: 'Tea' }) });
  const { order, email } = (await response.json()) as { order: number; email: string };
  expect(order).toBe(1);
  const get = async () => (await (await fetch(`${url}/emails/${email}`)).json()) as { state: string; confirmedBy: string };

  // The first connection drops after the server accepted the email. The Sent folder settles it.
  const sent = await waitFor(async () => ((await get()).state === 'sent' ? get() : null), 'the email to be sent', 15_000);
  expect(sent.confirmedBy).toBe('sent-folder');
  expect(t.mailbox.accepted.map((m) => header(m, 'Subject'))).toEqual(['Order 1']);

  const again = await fetch(`${url}/emails/${email}/resend`, { method: 'POST' });
  expect(again.status).toBe(409);
  expect((await fetch(`${url}/nothing`)).status).toBe(404);
});
