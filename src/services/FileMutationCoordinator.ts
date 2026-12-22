/** Serializes mutations to the same canonical file path within this process. */
export class FileMutationCoordinator {
  private readonly queues = new Map<string, Promise<void>>();

  async run<T>(filePath: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(filePath);
    let resolveResult!: (value: T) => void;
    let rejectResult!: (reason?: unknown) => void;
    const result = new Promise<T>((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });

    const queued = (async () => {
      await previous?.catch(() => undefined);
      try {
        resolveResult(await operation());
      } catch (error) {
        rejectResult(error);
        throw error;
      }
    })();
    const tail = queued.catch(() => undefined);
    this.queues.set(filePath, tail);

    try {
      return await result;
    } finally {
      if (this.queues.get(filePath) === tail) this.queues.delete(filePath);
    }
  }

  /** Hold several files at once. A fixed order keeps two overlapping operations from waiting on each other. */
  async runAll<T>(filePaths: readonly string[], operation: () => Promise<T>): Promise<T> {
    const [first, ...rest] = [...new Set(filePaths)].sort();
    if (first === undefined) return operation();
    return this.run(first, () => this.runAll(rest, operation));
  }
}

export const fileMutationCoordinator = new FileMutationCoordinator();
