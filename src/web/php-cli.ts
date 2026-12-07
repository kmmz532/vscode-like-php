// CLI Worker のホスト側。資材の読み込み、Workerの起動、入力待ちの仲介、中断を担当する。
// vscode に依存しないので、ブラウザ上の単体テスト（scripts/runtime-test.mjs）からも使う。
import {
  STDIN_CAPACITY,
  STDIN_CONTROL_BYTES,
  type CliRequest,
  type CliResult,
  type CliRunMessage,
  type CliWorkerMessage,
  type RuntimeManifest,
} from "./runtime";
import type { TerminalIO } from "./terminal-io";
import { createWorker, request as workerRequest } from "./worker";

export interface CliHost {
  /** 同梱しているPHPの版と拡張の一覧。 */
  manifest(): Promise<RuntimeManifest>;
  /**
   * CLIで1回実行する。io があれば出力を逐次 io に流し、入力待ちのときに io から行を読む。
   * io がなければ、出力は結果にまとめて返し、標準入力は request.stdin だけを使う。
   * signal が中断されるとWorkerを破棄する。timeLimit（ミリ秒）は入力待ちの時間を含めない。
   */
  runCli(request: CliRequest, signal?: AbortSignal, io?: TerminalIO, timeLimit?: number): Promise<CliResult>;
}

export function createCliHost(asset: (name: string) => Promise<Uint8Array>): CliHost {
  const cache = new Map<string, Promise<Uint8Array>>();
  const load = (name: string) => {
    let loading = cache.get(name);
    if (!loading) {
      loading = asset(name).catch((error) => {
        cache.delete(name);
        throw new Error(`Could not load Like-PHP asset '${name}': ${error instanceof Error ? error.message : String(error)}`);
      });
      cache.set(name, loading);
    }
    return loading;
  };
  const manifest = () => load("extensions.json").then((bytes) => JSON.parse(new TextDecoder().decode(bytes)) as RuntimeManifest);

  return {
    manifest,
    async runCli(request, signal, io, timeLimit = 0) {
      signal?.throwIfAborted();
      const available = await manifest();
      if (!available.versions.includes(request.version)) {
        throw new Error(`PHP ${request.version} is not bundled with Like-PHP. Available: ${available.versions.join(", ")}.`);
      }
      const libs: CliRunMessage["libs"] = [];
      for (const extension of request.extensions) {
        const entries = available.extensions[request.version]?.[extension];
        if (!entries) throw new Error(`Unknown PHP extension: ${extension}`);
        for (const entry of entries) {
          if (libs.some((lib) => lib.name === entry.name)) continue;
          libs.push({ name: entry.name, data: await load(entry.file), ini: entry.ini });
        }
      }
      // 初回の実行まで、php-wasmの資材は読み込まない。
      const [wasm, script] = await Promise.all([load(`php-${request.version}-cli.wasm`), load("php-cli.js")]);
      signal?.throwIfAborted();
      const worker = createWorker(script);
      try {
        const message: CliRunMessage = { request, wasm, libs, interactive: Boolean(io && signal) };
        if (io && signal) return await runInteractive(worker.worker, message, io, signal, timeLimit);
        return await workerRequest<CliResult>(worker.worker, message, signal, timeLimit);
      } finally {
        worker.dispose();
      }
    },
  };
}

/**
 * ホストが端末から読んだ行を、止まっているWorkerへ共有メモリで渡す。
 * Atomics.wait で止まっているWorkerにはメッセージが届かないので、データは共有メモリに置いて起こす。
 */
class StdinChannel {
  readonly buffer = new SharedArrayBuffer(STDIN_CONTROL_BYTES + STDIN_CAPACITY);
  private readonly control = new Int32Array(this.buffer, 0, 4);
  private readonly data = new Uint8Array(this.buffer, STDIN_CONTROL_BYTES);
  /** 共有メモリに入りきらなかった、前の行の残り。 */
  private rest = new Uint8Array(0);

  async serve(readLine: () => Promise<string | null>): Promise<void> {
    while (!this.rest.length) {
      const line = await readLine();
      if (line === null) {
        this.signal(2, 0);
        return;
      }
      // 契約では改行を含むが、含まない行が来ても1行として読ませる。
      this.rest = new TextEncoder().encode(line.endsWith("\n") ? line : `${line}\n`);
    }
    const count = Math.min(this.rest.length, STDIN_CAPACITY);
    this.data.set(this.rest.subarray(0, count));
    this.rest = this.rest.subarray(count);
    this.signal(1, count);
  }

  private signal(state: number, length: number): void {
    Atomics.store(this.control, 1, length);
    Atomics.store(this.control, 0, state);
    Atomics.notify(this.control, 0);
  }
}

async function runInteractive(
  worker: Worker,
  message: CliRunMessage,
  io: TerminalIO,
  signal: AbortSignal,
  timeLimit: number,
): Promise<CliResult> {
  signal.throwIfAborted();
  // SharedArrayBuffer が使えない環境では、`readline()` だけが入力を待てる。
  const channel = typeof SharedArrayBuffer === "function" ? new StdinChannel() : undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let interrupt: (() => void) | undefined;
  let finished = false;
  try {
    return await new Promise<CliResult>((resolve, reject) => {
      const watchExecution = () => {
        if (timeLimit) timeout = setTimeout(() => reject(new Error(`Timed out after ${timeLimit / 1000} seconds.`)), timeLimit);
      };
      interrupt = () => reject(signal.reason ?? new Error("Interrupted."));
      signal.addEventListener("abort", interrupt, { once: true });
      worker.onmessage = ({ data }: MessageEvent<CliWorkerMessage>) => {
        if (!("type" in data)) {
          resolve(data);
        } else if (data.type === "started") {
          watchExecution();
        } else if (data.type === "output") {
          io.write(data.text);
        } else {
          // 入力待ちの間は、実行時間に数えない。
          clearTimeout(timeout);
          const kind = data.type;
          const read = kind === "stdin"
            ? channel!.serve(() => io.readLine())
            : io.readLine().then((line) => {
              if (!finished && !signal.aborted) worker.postMessage({ line });
            });
          void read.then(() => {
            if (!finished && !signal.aborted) watchExecution();
          }).catch(reject);
        }
      };
      worker.onmessageerror = () => reject(new Error("Could not read the PHP worker response."));
      worker.onerror = (event) => reject(new Error(event.message || "Could not start the PHP worker."));
      // 実行時間は、Workerが実行を始めた通知（"started"）から数える。wasmの読み込みは含めない。
      worker.postMessage({ ...message, stdin: channel?.buffer });
    });
  } finally {
    finished = true;
    clearTimeout(timeout);
    if (interrupt) signal.removeEventListener("abort", interrupt);
    worker.onmessage = null;
    worker.onmessageerror = null;
    worker.onerror = null;
  }
}
