/**
 * The command line sends real email, so these tests check only that it stops before doing so.
 * They run in an empty folder, with made-up credentials at most, and never pass --yes.
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';

const script = resolve(import.meta.dirname, '../scripts/gmail-experiment.ts');
// The script is a TypeScript file run directly by Node, which needs 22.18+ or 24+.
const runsTypeScript = Boolean((process.features as { typescript?: unknown }).typescript);

function runCli(envFile?: string): Promise<{ code: number | null; output: string }> {
  const cwd = mkdtempSync(join(tmpdir(), 'outbox-cli-'));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  if (envFile !== undefined) writeFileSync(join(cwd, '.env'), envFile);

  const env = { ...process.env };
  for (const name of ['GMAIL_USER', 'GMAIL_APP_PASSWORD', 'EXPERIMENT_TO']) delete env[name];

  return new Promise((done) => {
    const child = execFile(process.execPath, [script], { cwd, env }, (_error, stdout, stderr) =>
      done({ code: child.exitCode, output: stdout + stderr }),
    );
    child.stdin?.end();
  });
}

it.runIf(runsTypeScript)('explains a missing .env', async () => {
  const { code, output } = await runCli();
  expect(code).toBe(1);
  expect(output).toContain('Copy .env.example to .env');
});

it.runIf(runsTypeScript)('names the missing setting', async () => {
  const { code, output } = await runCli('GMAIL_USER=nobody@example.test\n');
  expect(code).toBe(1);
  expect(output).toContain('GMAIL_APP_PASSWORD is missing');
});

it.runIf(runsTypeScript)('does not send without a confirmation', async () => {
  const { code, output } = await runCli(
    'GMAIL_USER=nobody@example.test\nGMAIL_APP_PASSWORD="made up"\nEXPERIMENT_TO=other@example.test\n',
  );
  expect(code).toBe(1);
  expect(output).toContain('Add --yes to send without being asked');
  expect(output).not.toContain('made up');
});
