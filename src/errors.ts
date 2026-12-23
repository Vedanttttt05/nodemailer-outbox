export type OutboxErrorCode =
  /** `send()` was called with something it can't use. */
  | 'INVALID_INPUT'
  /** The key already belongs to an email with different content. */
  | 'KEY_CONFLICT'
  /** An attachment can't be read. */
  | 'ATTACHMENT_UNREADABLE'
  /** No email has this id. */
  | 'NOT_FOUND'
  /** The email is not in a state that allows this, for example resending an email that was sent. */
  | 'WRONG_STATE'
  /** The email can't be cancelled, because an earlier attempt of it had an unclear result. */
  | 'MAY_HAVE_BEEN_SENT'
  /** The old attempt could still be running, so a resend might cross with it. Try again later. */
  | 'ATTEMPT_MAY_BE_RUNNING'
  /** The Sent folder could not be checked before a resend. */
  | 'SENT_CHECK_FAILED';

export class OutboxError extends Error {
  readonly code: OutboxErrorCode;

  constructor(code: OutboxErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'OutboxError';
    this.code = code;
  }
}

export function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}
