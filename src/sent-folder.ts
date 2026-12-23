import { ImapFlow } from 'imapflow';
import type { Credentials } from './auth.ts';
import { toError } from './errors.ts';
import { OUTBOX_ATTEMPT_HEADER, OUTBOX_ID_HEADER } from './message.ts';
import type { EmailRow, SentCheckResult, SentCopy } from './store.ts';
import type { ImapSettings } from './types.ts';

/** How many of the newest messages to compare one by one when the server can't search our header. */
const RECENT_MESSAGES = 200;
const TIMEOUT_MS = 60_000;

type Wanted = Pick<EmailRow, 'id' | 'message_id'>;

/**
 * Looks for copies of the emails in the Sent folder, over one new connection. Never throws: a
 * problem is returned as `{ error }`, so it can't be mistaken for "nothing found".
 */
export async function checkSentFolder(
  settings: ImapSettings,
  credentials: Credentials,
  emails: Wanted[],
): Promise<Map<string, SentCheckResult>> {
  const results = new Map<string, SentCheckResult>();
  let client: ImapFlow | null = null;
  const timer = setTimeout(() => client?.close(), TIMEOUT_MS); // makes the command in flight reject
  try {
    client = await connect(settings, credentials);
    await client.mailboxOpen(await findSentFolder(client, settings), { readOnly: true });
    for (const email of emails) results.set(email.id, { copies: await findCopies(client, email) });
  } catch (error) {
    const message = describeImapError(error);
    for (const email of emails) if (!results.has(email.id)) results.set(email.id, { error: message });
  } finally {
    clearTimeout(timer);
    client?.close();
  }
  return results;
}

async function connect(settings: ImapSettings, credentials: Credentials): Promise<ImapFlow> {
  const open = async (renewToken: boolean) => {
    const { host, port, secure, tls } = settings;
    const auth = await credentials.forImap(renewToken);
    const client = new ImapFlow({ host, port, secure, auth, logger: false, ...(tls && { tls }) });
    // A lost connection also rejects the command in flight. Without a listener Node would exit.
    client.on('error', () => {});
    await client.connect();
    return client;
  };
  try {
    return await open(false);
  } catch (error) {
    // The saved OAuth2 token may be too old. Ask for a new one, once.
    const refused = (error as { authenticationFailed?: boolean }).authenticationFailed;
    if (refused && credentials.isOAuth2) return open(true);
    throw error;
  }
}

async function findSentFolder(client: ImapFlow, settings: ImapSettings): Promise<string> {
  if (settings.sentFolder !== undefined) return settings.sentFolder;
  // ImapFlow also guesses by name and reports that as "name". Only the server's own flag counts.
  const sent = (await client.list()).find((f) => f.specialUse === '\\Sent' && f.specialUseSource === 'extension');
  if (!sent) throw new Error('The IMAP server does not flag its Sent folder. Set imap.sentFolder to its name');
  return sent.path;
}

async function findCopies(client: ImapFlow, email: Wanted): Promise<SentCopy[]> {
  const byMessageId = await search(client, 'message-id', email.message_id);
  const byOutboxId = await search(client, OUTBOX_ID_HEADER, email.id);
  const found = [...new Set([...(byMessageId ?? []), ...(byOutboxId ?? [])])];
  if (found.length > 0) return readCopies(client, found.join(','), true, email);

  // Nothing found. Believe that only if this server can search our header at all, which it shows by
  // finding any message that has it. Otherwise compare the newest messages one by one.
  const canSearch = byMessageId !== null && ((await search(client, OUTBOX_ID_HEADER, true)) ?? []).length > 0;
  const total = client.mailbox ? client.mailbox.exists : 0;
  if (canSearch || total === 0) return [];
  return readCopies(client, `${Math.max(1, total - RECENT_MESSAGES + 1)}:*`, false, email);
}

/** Returns UIDs, or null if the server refused to search. `true` finds any message with the header. */
async function search(client: ImapFlow, header: string, value: string | true): Promise<number[] | null> {
  const uids = await client.search({ header: { [header]: value } }, { uid: true });
  return uids || null;
}

/** IMAP search matches parts of a value, and servers have bugs. So compare the headers ourselves. */
async function readCopies(client: ImapFlow, range: string, uid: boolean, email: Wanted): Promise<SentCopy[]> {
  const names = ['message-id', OUTBOX_ID_HEADER, OUTBOX_ATTEMPT_HEADER];
  const copies: SentCopy[] = [];
  for (const message of await client.fetchAll(range, { uid: true, headers: names }, { uid })) {
    const headers = parseHeaders(message.headers);
    const outboxId = headers.get(OUTBOX_ID_HEADER.toLowerCase());
    if (outboxId !== email.id && headers.get('message-id') !== email.message_id) continue;
    const attempt = Number(headers.get(OUTBOX_ATTEMPT_HEADER.toLowerCase()));
    copies.push({ attempt: Number.isInteger(attempt) && attempt > 0 ? attempt : null });
  }
  return copies;
}

/** Names become lower case: Gmail delivered `X-Outbox-Id` as `X-Outbox-ID`. */
export function parseHeaders(raw: Buffer | undefined): Map<string, string> {
  const headers = new Map<string, string>();
  const unfolded = (raw?.toString('utf8') ?? '').replace(/\r?\n[ \t]+/g, ' ');
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }
  return headers;
}

function describeImapError(error: unknown): string {
  const { message, code, responseText } = toError(error) as Error & { code?: string; responseText?: string };
  return [code, message, responseText].filter(Boolean).join(': ').slice(0, 1000);
}
