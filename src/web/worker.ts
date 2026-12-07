export interface Result {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface WorkerHandle {
  worker: Worker;
  dispose(): void;
}

export function createWorker(source: Uint8Array): WorkerHandle {
  const url = URL.createObjectURL(new Blob([Uint8Array.from(source)], { type: "text/javascript" }));
  try {
    const worker = new Worker(url);
    return {
      worker,
      dispose() {
        worker.terminate();
        URL.revokeObjectURL(url);
      },
    };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

/** timeoutを省略するか0にすると、時間で打ち切らない。 */
export async function request<T>(
  worker: Worker,
  input: object,
  signal?: AbortSignal,
  timeout?: number,
  transfer: Transferable[] = [],
): Promise<T> {
  signal?.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      abort = () => reject(signal?.reason ?? new Error("Interrupted."));
      signal?.addEventListener("abort", abort, { once: true });
      if (timeout) timer = setTimeout(() => reject(new Error(`Timed out after ${timeout / 1000} seconds.`)), timeout);
      worker.onmessage = ({ data }: MessageEvent<T>) => resolve(data);
      worker.onmessageerror = () => reject(new Error("Could not read the worker response."));
      worker.onerror = (event) => reject(new Error(event.message || "Could not start the worker."));
      worker.postMessage(input, transfer);
    });
  } finally {
    if (abort) signal?.removeEventListener("abort", abort);
    clearTimeout(timer);
    worker.onmessage = null;
    worker.onmessageerror = null;
    worker.onerror = null;
  }
}
