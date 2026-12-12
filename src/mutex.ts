/**
 * Simple FIFO async mutex to serialize browser UI operations.
 */
export class AsyncMutex {
  private chain: Promise<void> = Promise.resolve();

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });

    const prev = this.chain;
    this.chain = prev.then(() => next);

    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}
