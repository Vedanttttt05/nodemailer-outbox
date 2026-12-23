import { Outbox } from './outbox.ts';
import type { OutboxOptions } from './types.ts';

export function createOutbox(options: OutboxOptions): Outbox {
  return new Outbox(options);
}

export type { Outbox };
export { OutboxError } from './errors.ts';
export type { OutboxErrorCode } from './errors.ts';
export { fromPrisma7, fromPrisma8 } from './prisma.ts';
export type { Prisma7Transaction, Prisma8Transaction } from './prisma.ts';
export { migrate, schemaSql } from './schema.ts';
export type {
  AttachmentInput,
  Auth,
  Database,
  DuplicateInfo,
  EmailFailure,
  EmailState,
  FailureReason,
  ImapSettings,
  OAuth2Auth,
  OutboxEmail,
  OutboxEvents,
  OutboxOptions,
  PasswordAuth,
  PauseInfo,
  PauseReason,
  Queryable,
  SendInput,
  SmtpSettings,
} from './types.ts';
