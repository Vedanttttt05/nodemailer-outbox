import { execFileSync } from 'node:child_process';

/** Child processes in the crash tests run the built library, so build it first. */
export default function build(): void {
  execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.build.json'], { stdio: 'inherit' });
}
