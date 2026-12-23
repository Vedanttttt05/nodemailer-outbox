import { fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import type { FakeMailbox } from './fake-mailbox.ts';
import { FAKE_AUTH } from './fake-mailbox.ts';

export type Task = 'send' | 'resend' | 'close' | 'cancel' | 'plain';

export interface CrashSettings {
  url: string;
  mailbox: FakeMailbox;
  task: Task;
  emailId?: string;
  /** Outbox options for the child. */
  options?: object;
  /** Kill the process the first time it reaches this step. */
  killAt?: string | undefined;
  /** Several workers use this mailbox, so its steps can't be told apart. Only watch the database. */
  sharedMailbox?: boolean;
}

export interface Worker {
  /** All steps so far, each name once, in order. */
  steps: string[];
  killed: Promise<void>;
  kill(): Promise<void>;
  /** Kills the process the next time it reaches this step. Resolves when it is dead. */
  killAt(step: string): Promise<void>;
}

/** Starts a real worker process, and kills it (as `kill -9` does) at the chosen step. */
export function startWorker({ url, mailbox, task, emailId, options, killAt, sharedMailbox }: CrashSettings): Worker {
  const connection = { host: '127.0.0.1', secure: false, auth: FAKE_AUTH };
  const settings = {
    transport: { ...connection, port: mailbox.smtpPort },
    imap: { ...connection, port: mailbox.imapPort },
    ...options,
  };
  const child: ChildProcess = fork(resolve(import.meta.dirname, 'crash-child.mjs'), [JSON.stringify({ url, task, emailId, settings })], {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    execArgv: [],
  });
  const exited = new Promise<void>((done) => child.once('exit', () => done()));
  const killed = Promise.withResolvers<void>();
  const steps: string[] = [];
  let dead = false;
  let target = killAt;

  /** Returns true if the process was killed at this step. */
  const reach = (step: string): boolean => {
    if (dead) return true;
    if (!steps.includes(step)) steps.push(step);
    if (step !== target) return false;
    void kill();
    return true;
  };
  const kill = async () => {
    dead = true;
    child.kill('SIGKILL');
    await exited;
    killed.resolve();
  };

  const worker: Worker = {
    steps,
    killed: killed.promise,
    kill,
    killAt(step) {
      target = step;
      return killed.promise;
    },
  };

  child.on('message', ({ id, step }: { id: number; step: string }) => {
    if (!reach(step) && child.connected) child.send({ id }, () => {});
  });
  if (sharedMailbox) return worker;
  mailbox.smtp.setHook((step) => (reach(`smtp ${step}`) ? 'drop' : undefined));
  mailbox.options.onImap = (command) => (reach(`imap ${command}`) ? 'drop' : undefined);
  return worker;
}

/** Gives the mailbox back to workers inside the test process. */
export function releaseMailbox(mailbox: FakeMailbox): void {
  mailbox.smtp.setHook(() => {});
  mailbox.options.onImap = () => {};
}
