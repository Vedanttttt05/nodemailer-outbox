/**
 * Phase 1 experiment: what does a mailbox provider do to our Message-ID and X-Outbox-Id headers,
 * and how long does a sent email take to show up in the Sent folder?
 *
 * This file holds the logic, so it can be tested against a fake server.
 * scripts/gmail-experiment.ts is the command line around it.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import type { SendMailOptions } from 'nodemailer';

export interface ServerOptions {
  host: string;
  port: number;
  secure: boolean;
  auth: { user: string; pass: string };
}

export interface ExperimentOptions {
  smtp: ServerOptions;
  imap: ServerOptions;
  from: string;
  to: string;
  count: number;
  /** Also send one extra pair that shares a Message-ID and X-Outbox-Id, like an owner's "resend". */
  duplicateTest: boolean;
  /** Pause between two looks at the Sent folder. */
  pollMs: number;
  /** How long to keep looking after the last email was accepted. */
  maxWaitMs: number;
  onProgress?: (line: string) => void;
}

/** The domain part of the Message-ID may decide whether a provider keeps it, so two are tried. */
export type Kind = 'sender-domain' | 'other-domain' | 'duplicate-pair';

/** One copy of an email found in the Sent folder. */
export interface SentCopy {
  uid: number;
  messageId: string | null;
  outboxId: string | null;
  /** Gmail is reported to move a Message-ID it replaces into this header. */
  googleOriginalMessageId: string | null;
  seenAt: number;
  /** Start of the last look that did not show this copy: it appeared between then and seenAt. */
  lastAbsentAt: number | null;
}

/** "refused" is the server rejecting the search. It must never be read as "not found". */
export type SearchOutcome = 'exact' | 'nothing' | 'wrong-messages' | 'refused' | 'unsupported';

export interface Sample {
  n: number;
  kind: Kind;
  messageId: string;
  outboxId: string;
  sendStartedAt: number | null;
  acceptedAt: number | null;
  smtpResponse: string | null;
  sendError: string | null;
  copies: SentCopy[];
  /** First time a Message-ID search returned anything. */
  searchFoundAt: number | null;
  searches: Partial<Record<SearchMethod, SearchOutcome>>;
}

export type SearchMethod = 'headerMessageId' | 'headerOutboxId' | 'gmailRfc822msgid';

export interface ExperimentResult {
  runId: string;
  startedAt: string;
  finishedAt: string;
  sentFolder: string;
  gmailExtensions: boolean;
  pollMs: number;
  maxWaitMs: number;
  samples: Sample[];
  /** Searches for IDs that were never sent. Anything but "nothing" means the method lies. */
  controls: Partial<Record<SearchMethod, SearchOutcome>>;
  /** Set when IMAP broke during the run. Missing copies then mean nothing. */
  imapError: string | null;
}

const OTHER_DOMAIN = 'mail.example.com';
const MAX_SEND_ERRORS = 3;

export async function runExperiment(options: ExperimentOptions): Promise<ExperimentResult> {
  const progress = options.onProgress ?? (() => {});
  const startedAt = new Date();
  const runId = randomBytes(4).toString('hex');
  const samples = planSamples(options);

  // One connection watches the folder, the other searches it, so neither slows the other's timing.
  const watcher = createImapClient(options.imap);
  const searcher = createImapClient(options.imap);
  // One SMTP connection for the whole run: one login instead of 20.
  const transport = nodemailer.createTransport({ ...options.smtp, pool: true, maxConnections: 1, maxMessages: Infinity });

  try {
    await Promise.all([watcher.connect(), searcher.connect()]);
    const sentFolder = await findSentFolder(watcher);
    const [mailbox] = await Promise.all([
      watcher.mailboxOpen(sentFolder, { readOnly: true }),
      searcher.mailboxOpen(sentFolder, { readOnly: true }),
    ]);
    const firstUid = mailbox.uidNext;
    const gmailExtensions = watcher.capabilities.has('X-GM-EXT-1');
    progress(`Sent folder found by its \\Sent flag: "${sentFolder}"`);

    const state = { stop: false, imapError: null as string | null };
    const guard = async (loop: Promise<void>) => {
      try {
        await loop;
      } catch (error) {
        state.imapError ??= describeError(error);
        state.stop = true;
      }
    };
    const loops = Promise.all([
      guard(watchSentFolder(watcher, firstUid, runId, samples, options.pollMs, state)),
      guard(searchByMessageId(searcher, samples, options.pollMs, state)),
    ]);

    let sendErrors = 0;
    for (const sample of samples) {
      if (state.imapError || sendErrors >= MAX_SEND_ERRORS) break;
      const authFailed = await sendSample(transport, options, runId, sample);
      if (sample.sendError) {
        sendErrors++;
        progress(`  #${sample.n} was not confirmed: ${sample.sendError} (not retried)`);
      } else {
        progress(`  #${sample.n} accepted`);
      }
      if (authFailed) break;
    }

    const deadline = Date.now() + options.maxWaitMs;
    const finished = () =>
      samples.every((s) => s.acceptedAt === null || (s.copies.length > 0 && s.searchFoundAt !== null));
    if (!finished()) progress(`Waiting up to ${options.maxWaitMs / 1000}s for the remaining Sent copies...`);
    while (!state.stop && !finished() && Date.now() < deadline) await sleep(Math.min(100, options.pollMs));
    state.stop = true;
    await loops;

    let controls: ExperimentResult['controls'] = {};
    if (!state.imapError) {
      try {
        progress('Comparing the ways to search...');
        controls = await compareSearchMethods(searcher, samples, gmailExtensions);
      } catch (error) {
        state.imapError = describeError(error);
      }
    }

    return {
      runId,
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      sentFolder,
      gmailExtensions,
      pollMs: options.pollMs,
      maxWaitMs: options.maxWaitMs,
      samples,
      controls,
      imapError: state.imapError,
    };
  } finally {
    transport.close();
    watcher.close();
    searcher.close();
  }
}

function planSamples(options: ExperimentOptions): Sample[] {
  const senderDomain = options.from.split('@').pop() ?? OTHER_DOMAIN;
  const samples: Sample[] = [];
  const add = (kind: Kind, messageId: string, outboxId: string) =>
    samples.push({
      n: samples.length + 1,
      kind,
      messageId,
      outboxId,
      sendStartedAt: null,
      acceptedAt: null,
      smtpResponse: null,
      sendError: null,
      copies: [],
      searchFoundAt: null,
      searches: {},
    });

  for (let i = 0; i < options.count; i++) {
    // Alternate, so a slow minute on the server hits both kinds equally.
    const kind = i % 2 === 0 ? 'sender-domain' : 'other-domain';
    add(kind, `<${randomUUID()}@${kind === 'sender-domain' ? senderDomain : OTHER_DOMAIN}>`, randomUUID());
  }
  if (options.duplicateTest) {
    const messageId = `<${randomUUID()}@${senderDomain}>`;
    const outboxId = randomUUID();
    add('duplicate-pair', messageId, outboxId);
    add('duplicate-pair', messageId, outboxId);
  }
  return samples;
}

function createImapClient(server: ServerOptions): ImapFlow {
  const client = new ImapFlow({ ...server, logger: false });
  // A lost connection also rejects the command in flight, which is where it is handled.
  // Without a listener Node would crash on the 'error' event.
  client.on('error', () => {});
  return client;
}

/** ImapFlow falls back to guessing by folder name. Only the server's own flag counts here. */
async function findSentFolder(client: ImapFlow): Promise<string> {
  const folders = await client.list();
  const sent = folders.find((f) => f.specialUse === '\\Sent' && f.specialUseSource === 'extension');
  if (!sent) throw new Error('The IMAP server does not mark any folder with the \\Sent flag');
  return sent.path;
}

async function sendSample(
  transport: { sendMail(mail: SendMailOptions): Promise<{ response: string }> },
  options: ExperimentOptions,
  runId: string,
  sample: Sample,
): Promise<boolean> {
  sample.sendStartedAt = Date.now();
  try {
    const info = await transport.sendMail({
      from: options.from,
      to: options.to,
      subject: `nodemailer-outbox experiment ${subjectTag(runId, sample.n)}`,
      text: 'Test email from the nodemailer-outbox phase 1 experiment. You can delete it.',
      messageId: sample.messageId,
      headers: { 'X-Outbox-Id': sample.outboxId },
    });
    sample.acceptedAt = Date.now();
    sample.smtpResponse = info.response;
    return false;
  } catch (error) {
    sample.sendError = describeError(error);
    return (error as { code?: string }).code === 'EAUTH';
  }
}

/** The subject identifies each email even if the provider replaces both of our headers. */
function subjectTag(runId: string, n: number): string {
  return `[${runId}-${n}]`;
}

async function watchSentFolder(
  client: ImapFlow,
  firstUid: number,
  runId: string,
  samples: Sample[],
  pollMs: number,
  state: { stop: boolean },
): Promise<void> {
  const seenUids = new Set<number>();
  let lastAbsentAt: number | null = null;
  while (!state.stop) {
    const pollStartedAt = Date.now();
    await client.noop(); // lets the server announce new messages
    const messages = await client.fetchAll(
      `${firstUid}:*`,
      { uid: true, headers: ['message-id', 'x-outbox-id', 'x-google-original-message-id', 'subject'] },
      { uid: true },
    );
    const seenAt = Date.now();
    for (const message of messages) {
      // "N:*" always includes the newest message, even when its UID is below N.
      if (message.uid < firstUid || seenUids.has(message.uid)) continue;
      seenUids.add(message.uid);
      const headers = parseHeaders(message.headers);
      const sample = samples.find((s) => headers.get('subject')?.includes(subjectTag(runId, s.n)));
      sample?.copies.push({
        uid: message.uid,
        messageId: headers.get('message-id') ?? null,
        outboxId: headers.get('x-outbox-id') ?? null,
        googleOriginalMessageId: headers.get('x-google-original-message-id') ?? null,
        seenAt,
        lastAbsentAt,
      });
    }
    lastAbsentAt = pollStartedAt;
    await sleep(pollMs);
  }
}

/** Search may lag behind the folder itself, and search is what the library will use. */
async function searchByMessageId(
  client: ImapFlow,
  samples: Sample[],
  pollMs: number,
  state: { stop: boolean },
): Promise<void> {
  while (!state.stop) {
    await client.noop();
    for (const sample of samples) {
      if (state.stop) return;
      if (sample.acceptedAt === null || sample.searchFoundAt !== null) continue;
      const uids = await client.search({ header: { 'message-id': sample.messageId } }, { uid: true });
      if (uids && uids.length > 0) sample.searchFoundAt = Date.now();
    }
    await sleep(pollMs);
  }
}

async function compareSearchMethods(
  client: ImapFlow,
  samples: Sample[],
  gmailExtensions: boolean,
): Promise<ExperimentResult['controls']> {
  const run = async (method: SearchMethod, messageId: string, outboxId: string, expected: number[]) => {
    if (method === 'gmailRfc822msgid' && !gmailExtensions) return 'unsupported' as const;
    const query =
      method === 'headerMessageId'
        ? { header: { 'message-id': messageId } }
        : method === 'headerOutboxId'
          ? { header: { 'x-outbox-id': outboxId } }
          : { gmraw: `rfc822msgid:${messageId}` };
    return judgeSearch(await client.search(query, { uid: true }), expected);
  };
  const methods: SearchMethod[] = ['headerMessageId', 'headerOutboxId', 'gmailRfc822msgid'];

  await client.noop();
  for (const sample of samples) {
    if (sample.copies.length === 0) continue;
    // Both emails of the duplicate pair share their IDs, so a search should return both.
    const expected = samples
      .filter((s) => s.outboxId === sample.outboxId)
      .flatMap((s) => s.copies.map((c) => c.uid));
    for (const method of methods) {
      sample.searches[method] = await run(method, sample.messageId, sample.outboxId, expected);
    }
  }
  const controls: ExperimentResult['controls'] = {};
  for (const method of methods) {
    controls[method] = await run(method, `<${randomUUID()}@${OTHER_DOMAIN}>`, randomUUID(), []);
  }
  return controls;
}

function judgeSearch(uids: number[] | false | undefined, expected: number[]): SearchOutcome {
  if (!uids) return 'refused';
  if (uids.length === 0) return 'nothing';
  const same = uids.length === expected.length && uids.every((uid) => expected.includes(uid));
  return same ? 'exact' : 'wrong-messages';
}

export function parseHeaders(raw: Buffer | undefined): Map<string, string> {
  const headers = new Map<string, string>();
  const unfolded = (raw?.toString('utf8') ?? '').replace(/\r?\n[ \t]+/g, ' ');
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }
  return headers;
}

function describeError(error: unknown): string {
  const e = error as { code?: string; responseCode?: number; message?: string };
  return [e.code, e.responseCode, e.message].filter(Boolean).join(' ');
}

/** Results are meant to be shared, so addresses are removed everywhere, server replies included. */
export function redact(result: ExperimentResult, secrets: string[]): ExperimentResult {
  let json = JSON.stringify(result);
  for (const secret of secrets) {
    if (secret) json = json.replaceAll(JSON.stringify(secret).slice(1, -1), '(hidden)');
  }
  return JSON.parse(json) as ExperimentResult;
}

export function formatReport(result: ExperimentResult): string {
  const accepted = result.samples.filter((s) => s.acceptedAt !== null);
  const seen = accepted.filter((s) => s.copies.length > 0);
  const lines: string[] = ['', `RESULTS  run ${result.runId}`, ''];

  lines.push(`Accepted by the SMTP server:  ${accepted.length} of ${result.samples.length}`);
  lines.push(`Seen in the Sent folder:      ${seen.length} of ${accepted.length}`);
  if (seen.length < accepted.length) {
    lines.push(`  ${accepted.length - seen.length} not seen within ${result.maxWaitMs / 1000}s. They may still appear later.`);
  }
  if (result.imapError) {
    lines.push(`  IMAP FAILED DURING THE RUN: ${result.imapError}`);
    lines.push('  Missing copies and searches below prove nothing.');
  }

  lines.push('', 'Headers in the Sent copy');
  for (const kind of ['sender-domain', 'other-domain', 'duplicate-pair'] as const) {
    const group = seen.filter((s) => s.kind === kind);
    if (group.length === 0) continue;
    const kept = group.filter((s) => s.copies.every((c) => c.messageId === s.messageId)).length;
    const moved = group.filter((s) => s.copies.some((c) => c.googleOriginalMessageId === s.messageId)).length;
    lines.push(`  Message-ID kept, ${kind}:`.padEnd(38) + `${kept} of ${group.length}` + (moved ? `  (${moved} moved to X-Google-Original-Message-ID)` : ''));
  }
  const outboxKept = seen.filter((s) => s.copies.every((c) => c.outboxId === s.outboxId)).length;
  lines.push('  X-Outbox-Id kept:'.padEnd(38) + `${outboxKept} of ${seen.length}`);

  lines.push('', `Time from the SMTP "accepted" reply (checked about every ${result.pollMs}ms)`);
  lines.push('  until visible in Sent:'.padEnd(38) + spread(seen.map((s) => s.copies[0]!.seenAt - s.acceptedAt!)));
  const searchable = accepted.filter((s) => s.searchFoundAt !== null);
  lines.push('  until found by Message-ID search:'.padEnd(38) + spread(searchable.map((s) => s.searchFoundAt! - s.acceptedAt!)));

  lines.push('', 'Ways to search (right answers; the control looks for an ID that was never sent)');
  const names: Record<SearchMethod, string> = {
    headerMessageId: 'HEADER Message-ID',
    headerOutboxId: 'HEADER X-Outbox-Id',
    gmailRfc822msgid: 'Gmail rfc822msgid:',
  };
  for (const method of Object.keys(names) as SearchMethod[]) {
    const outcomes = seen.map((s) => s.searches[method]).filter((o) => o !== undefined);
    const wrong = [...new Set(outcomes.filter((o) => o !== 'exact'))];
    lines.push(
      `  ${names[method]}`.padEnd(38) +
        `${outcomes.filter((o) => o === 'exact').length} of ${outcomes.length}` +
        (wrong.length ? `  (others: ${wrong.join(', ')})` : '') +
        `  control: ${result.controls[method] ?? 'not run'}`,
    );
  }

  const extra = seen.filter((s) => s.copies.length > 1);
  if (extra.length) lines.push('', `MORE THAN ONE COPY in Sent for: ${extra.map((s) => `#${s.n}`).join(', ')}`);
  const pair = accepted.filter((s) => s.kind === 'duplicate-pair');
  if (pair.length === 2) {
    const copies = pair.reduce((sum, s) => sum + s.copies.length, 0);
    lines.push('', `Duplicate test: 2 emails with the same IDs were accepted, ${copies} seen in Sent.`);
  }
  const failed = result.samples.filter((s) => s.sendError);
  if (failed.length) {
    lines.push('', 'Send errors (never retried):');
    for (const s of failed) lines.push(`  #${s.n}: ${s.sendError}`);
  }
  return lines.join('\n');
}

function spread(values: number[]): string {
  if (values.length === 0) return 'no data';
  const sorted = [...values].sort((a, b) => a - b);
  const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
  const middle = sorted.length / 2;
  const median = Number.isInteger(middle) ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[Math.floor(middle)]!;
  const early = sorted.filter((v) => v < 0).length;
  return (
    `min ${seconds(sorted[0]!)}, median ${seconds(median)}, max ${seconds(sorted.at(-1)!)} (n=${sorted.length})` +
    (early ? `, ${early} before the reply arrived` : '')
  );
}
