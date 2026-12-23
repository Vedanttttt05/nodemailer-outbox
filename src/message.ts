import { randomUUID } from 'node:crypto';
import { domainToASCII } from 'node:url';
import addressparser from 'nodemailer/lib/addressparser';
import MailComposer from 'nodemailer/lib/mail-composer';
import type { LoadedAttachment } from './attachments.ts';
import { OutboxError } from './errors.ts';
import type { EmailRow } from './store.ts';
import type { SendInput } from './types.ts';

/** Recipients can see these headers. They hold random IDs and a number, never app data. */
export const OUTBOX_ID_HEADER = 'X-Outbox-Id';
export const OUTBOX_ATTEMPT_HEADER = 'X-Outbox-Attempt';

export interface BuiltMessage {
  envelope: { from: string; to: string[] };
  raw: Buffer;
}

export async function buildMessage(email: EmailRow, attachments: LoadedAttachment[]): Promise<BuiltMessage> {
  const message = new MailComposer({
    messageId: email.message_id,
    headers: { [OUTBOX_ID_HEADER]: email.id, [OUTBOX_ATTEMPT_HEADER]: String(email.attempt) },
    from: email.from_address,
    to: email.to_address,
    subject: email.subject,
    ...(email.html !== null && { html: email.html }),
    ...(email.text !== null && { text: email.text }),
    ...(email.in_reply_to !== null && { inReplyTo: email.in_reply_to }),
    ...(email.reference_ids.length > 0 && { references: email.reference_ids }),
    attachments: attachments.map((a) => ({
      filename: a.filename,
      content: a.content,
      ...(a.contentType !== null && { contentType: a.contentType }),
      ...(a.cid !== null && { cid: a.cid }),
    })),
    // Everything is already in memory. Nothing in the content may make Nodemailer open a file or URL.
    disableFileAccess: true,
    disableUrlAccess: true,
  }).compile();

  const { from, to } = message.getEnvelope();
  if (!from || to.length !== 1) throw new Error('The email needs one valid sender and one valid recipient');
  return { envelope: { from, to }, raw: await message.build() };
}

/** The Message-ID uses the sender's domain, as mail programs do. */
export function createMessageId(from: string): string {
  const domain = singleAddress('from', from).split('@').pop()!;
  return `<${randomUUID()}@${domainToASCII(domain) || 'localhost'}>`;
}

export function validate(input: SendInput): void {
  const invalid = (message: string): never => {
    throw new OutboxError('INVALID_INPUT', message);
  };
  if (typeof input !== 'object' || input === null) invalid('send() needs an email object');
  for (const field of ['key', 'from', 'to', 'subject'] as const) {
    if (typeof input[field] !== 'string') invalid(`"${field}" must be a string`);
  }
  if (input.key === '') invalid('"key" must not be empty');
  for (const field of ['html', 'text', 'inReplyTo'] as const) {
    if (input[field] !== undefined && typeof input[field] !== 'string') invalid(`"${field}" must be a string`);
  }
  if (input.html === undefined && input.text === undefined) invalid('The email needs "html" or "text"');
  if (input.references !== undefined && !isListOf(input.references, (r) => typeof r === 'string')) {
    invalid('"references" must be a list of Message-IDs');
  }
  if (input.attachments !== undefined && !isListOf(input.attachments, (a) => typeof a?.path === 'string')) {
    invalid('"attachments" must be a list of { path }. Only file paths are supported');
  }
  singleAddress('from', input.from);
  singleAddress('to', input.to);
}

function singleAddress(field: 'from' | 'to', value: string): string {
  const [first, ...others] = addressparser(value, { flatten: true });
  if (others.length > 0) throw new OutboxError('INVALID_INPUT', `"${field}" must be exactly one address`);
  if (!first || !/^[^\s@]+@[^\s@]+$/.test(first.address)) {
    throw new OutboxError('INVALID_INPUT', `"${field}" is not a valid email address`);
  }
  return first.address;
}

function isListOf(value: unknown, check: (item: any) => boolean): boolean {
  return Array.isArray(value) && value.every(check);
}
