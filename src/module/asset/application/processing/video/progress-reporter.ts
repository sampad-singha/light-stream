/**
 * Turns an encoder's frequent progress callbacks into rare database writes (ADR 020): at
 * most one per interval, only when the whole percent changed, one at a time. 100 is written
 * by whoever finishes the task, never from here. A failed write is dropped: progress is
 * informative, never worth failing the job over.
 */
export class ProgressReporter {
  private lastPercent = -1;
  private lastWriteAt = Number.NEGATIVE_INFINITY;
  private writing: Promise<void> = Promise.resolve();

  constructor(
    private readonly write: (percent: number) => Promise<void>,
    private readonly intervalMs: number,
    private readonly now: () => number,
  ) {}

  /** `fraction`: 0–1 of the work done. */
  report(fraction: number): void {
    const percent = Math.max(0, Math.min(99, Math.floor(fraction * 100)));
    if (percent === this.lastPercent) return;
    const now = this.now();
    if (now - this.lastWriteAt < this.intervalMs) return;
    this.lastPercent = percent;
    this.lastWriteAt = now;
    this.writing = this.writing
      .then(() => this.write(percent))
      .catch(() => undefined);
  }

  /** Waits for the last write, so it can't land after the task's final state. */
  flush(): Promise<void> {
    return this.writing;
  }
}
