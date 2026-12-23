import { performance } from 'node:perf_hooks';

/**
 * A time limit that also notices when the machine was asleep. The monotonic clock can stop while a
 * laptop or VM is suspended, and the wall clock can be set back, so the larger of the two counts.
 */
export class Deadline {
  readonly #ms: number;
  readonly #monotonicStart = performance.now();
  readonly #wallStart = Date.now();

  constructor(ms: number) {
    this.#ms = ms;
  }

  remaining(): number {
    const elapsed = Math.max(performance.now() - this.#monotonicStart, Date.now() - this.#wallStart);
    return Math.max(0, this.#ms - elapsed);
  }

  get expired(): boolean {
    return this.remaining() === 0;
  }
}
