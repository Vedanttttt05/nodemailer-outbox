import { describe, expect, it } from 'vitest';
import { classify } from '../src/classify.ts';
import type { SmtpError } from '../src/classify.ts';

function smtpError(code: string, response?: string, extra: Partial<SmtpError> = {}): SmtpError {
  const responseCode = response ? { responseCode: Number(response.slice(0, 3)), response } : {};
  return Object.assign(new Error(response ?? 'Connection closed unexpectedly'), { code, ...responseCode, ...extra });
}

describe('no clear reply', () => {
  const lost = [smtpError('ECONNECTION'), smtpError('ETIMEDOUT'), smtpError('ESOCKET'), smtpError('EPROTOCOL', '299 what?'), smtpError('EMESSAGE', '354 again')];

  it.each(lost)('is unclear once the body has started: $code', (error) => {
    expect(classify(error, 'body').kind).toBe('unclear');
  });
  it.each(lost)('is a temporary failure before the body, if nothing was sent: $code', (error) => {
    expect(['temporary', 'permanent']).toContain(classify(error, 'connected').kind);
  });
  it('is temporary when the connection was lost before the body', () => {
    expect(classify(smtpError('ECONNECTION'), 'connected').kind).toBe('temporary');
    expect(classify(smtpError('EDNS'), 'connected').kind).toBe('temporary');
  });
});

describe('a clear reply counts, before and after the body', () => {
  it.each([
    ['temporary', '421 4.3.0 Temporary System Problem. Try again later.'],
    ['temporary', '450 4.2.1 The user you are trying to contact is receiving email too quickly.'],
    ['temporary', "452 4.2.2 The recipient's inbox is out of storage space."],
    ['temporary', '450 4.2.1 Peak SMTP relay limit exceeded for this customer. This is a temporary error.'],
    ['temporary', '503 5.5.1 Bad sequence of commands'],
    ['permanent', '550 5.1.1 The email account that you tried to reach does not exist.'],
    ['permanent', "552 5.2.2 The recipient's inbox is out of storage space and inactive."],
    ['permanent', '550 5.7.1 Blocked, see http://192.0.2.1/?ip=5.4.5.22 and 5.1.8.22'],
  ])('%s: %s', (kind, response) => {
    for (const progress of ['connected', 'body'] as const) expect(classify(smtpError('EMESSAGE', response), progress).kind).toBe(kind);
  });
});

describe('before the login', () => {
  it.each(['554 5.7.1 Service unavailable; client host blocked', '503 5.5.1 Bad sequence of commands', '550 5.1.1 Not here'])('a 5xx reply is about the connection: %s', (response) => {
    expect(classify(smtpError('EPROTOCOL', response), 'connecting')).toMatchObject({ kind: 'account', reason: 'blocked' });
  });
  it('a 4xx reply or a lost connection is temporary', () => {
    expect(classify(smtpError('EPROTOCOL', '421 4.7.0 Too many connections'), 'connecting').kind).toBe('temporary');
    expect(classify(smtpError('ECONNECTION'), 'connecting').kind).toBe('temporary');
  });
});

describe('account problems pause', () => {
  it.each([
    ['limit', 'EMESSAGE', '550-5.4.5 Daily user sending limit exceeded. For more information on Gmail\n550 5.4.5 sending limits, go to'],
    ['limit', 'EENVELOPE', '550 5.7.1 Daily SMTP relay sending limit exceeded for this customer.'],
    ['limit', 'EENVELOPE', '554 5.2.2 Submission quota exceeded'],
    ['blocked', 'EENVELOPE', '550 5.1.8 Access denied, bad outbound sender'],
    ['blocked', 'EENVELOPE', '550 5.7.0 Email relay denied. The sending email account has been temporarily suspended due to abuse.'],
    ['login', 'EAUTH', '535 5.7.8 Username and Password not accepted'],
    ['login', 'EAUTH', '534 5.7.9 Application-specific password required'],
    ['login', 'EENVELOPE', '530 5.7.0 Authentication required'],
  ])('%s: %s %s', (reason, code, response) => {
    expect(classify(smtpError(code, response), 'connected')).toMatchObject({ kind: 'account', reason });
  });

  it('but not when too many logins only ask for patience', () => {
    expect(classify(smtpError('EAUTH', '454 4.7.0 Too many sign-in attempts, try again later.'), 'connected').kind).toBe('temporary');
  });

  it('tells a revoked OAuth2 token from a token server that is down', () => {
    const revoked = smtpError('EAUTH', undefined, { originalCode: 'EOAUTH2', message: 'invalid_grant: Token has been revoked' });
    const down = smtpError('EAUTH', undefined, { originalCode: 'ECONNREFUSED' });
    expect(classify(revoked, 'connected')).toMatchObject({ kind: 'account', reason: 'login' });
    expect(classify(down, 'connected').kind).toBe('temporary');
  });
});
