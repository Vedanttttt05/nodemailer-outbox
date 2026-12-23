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

describe('the reason of a failure', () => {
  const refused = (command: string, response: string, code = 'EENVELOPE') => smtpError(code, response, { command });

  it.each([
    ['recipient', refused('RCPT TO', '550 5.1.1 No such user'), 550],
    ['recipient', refused('RCPT TO', '450 4.2.1 Try later'), 450],
    ['recipient', refused('RCPT TO', "552 5.2.2 The recipient's inbox is out of storage space"), 552],
    ['sender', refused('MAIL FROM', '553 5.7.1 Sender address rejected: not owned by user'), 553],
    ['content', refused('MAIL FROM', '552 5.3.4 Message size exceeds fixed limit'), 552],
    ['content', refused('MAIL FROM', '554 5.3.4 Message too big'), 554],
    // The server is about to hang up. That says nothing about the address it was asked for.
    ['connection', refused('RCPT TO', '421 4.7.0 Closing connection'), 421],
    ['other', refused('DATA', '554 5.5.1 No valid recipients'), 554],
    ['connection', smtpError('ECONNECTION'), null],
    ['connection', smtpError('ETIMEDOUT'), null],
    ['connection', smtpError('EDNS'), null],
    ['content', smtpError('EMESSAGE', undefined, { command: 'MAIL FROM', message: 'Message size larger than allowed 10' }), null],
    // Refused by Nodemailer, not by the server.
    ['other', smtpError('EENVELOPE', undefined, { command: 'API', message: 'Invalid recipient "x"' }), null],
    ['other', smtpError('ESTREAM', undefined, { command: 'API' }), null],
    ['other', smtpError('EAUTH', undefined, { originalCode: 'ECONNREFUSED', command: 'AUTH XOAUTH2' }), null],
    ['other', smtpError('EAUTH', '454 4.7.0 Too many sign-in attempts', { command: 'AUTH PLAIN' }), 454],
  ] as const)('before the body is "%s": %s', (reason, error, replyCode) => {
    expect(classify(error, 'connected')).toMatchObject({ failure: { reason, replyCode } });
  });

  it.each([
    ['content', smtpError('EMESSAGE', '554 5.7.1 Looks like spam', { command: 'DATA' }), 554],
    ['content', smtpError('EMESSAGE', '451 4.3.0 Try later', { command: 'DATA' }), 451],
    ['connection', smtpError('EMESSAGE', '421 4.3.0 Closing', { command: 'DATA' }), 421],
    ['connection', smtpError('ECONNECTION'), null],
    ['other', smtpError('EPROTOCOL', '299 what?'), 299],
  ] as const)('after the body is "%s": %s', (reason, error, replyCode) => {
    expect(classify(error, 'body')).toMatchObject({ failure: { reason, replyCode } });
  });

  it('is "connection" for everything before the login', () => {
    expect(classify(smtpError('EPROTOCOL', '554 5.7.1 Client host blocked'), 'connecting')).toMatchObject({ failure: { reason: 'connection', replyCode: 554 } });
    expect(classify(smtpError('ESOCKET'), 'connecting')).toMatchObject({ failure: { reason: 'connection', replyCode: null } });
  });

  it('never blames the address for an account problem', () => {
    for (const command of ['MAIL FROM', 'RCPT TO', 'DATA']) {
      expect(classify(refused(command, '550 5.4.5 Daily user sending limit exceeded'), 'connected')).toMatchObject({ kind: 'account', failure: { reason: 'other', replyCode: 550 } });
    }
    expect(classify(smtpError('EMESSAGE', '550 5.4.5 Daily user sending limit exceeded', { command: 'DATA' }), 'body')).toMatchObject({ failure: { reason: 'other' } });
  });
});
