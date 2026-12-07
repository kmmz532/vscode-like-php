import "./worker-shim";
// php-cli-wasm を動かすWorker。コマンドごとに起動して、終わったら破棄する。
// php-wasmのAPIに触れるのはこのファイルだけ。他のファイルは runtime.ts の契約を通して使う。
import { PhpCliWeb } from "php-cli-wasm/PhpCliWeb";
import {
  STDIN_CONTROL_BYTES,
  WORKSPACE_ROOT,
  type CliResult,
  type CliRunMessage,
  type CliWorkerMessage,
  type RuntimeFile,
} from "./runtime";

/** Emscriptenの仮想ファイルシステムのうち、使うものだけ。 */
interface EmscriptenFS {
  mkdir(path: string): void;
  writeFile(path: string, data: Uint8Array): void;
  readFile(path: string): Uint8Array;
  readdir(path: string): string[];
  stat(path: string): { mode: number };
  isDir(mode: number): boolean;
  isFile(mode: number): boolean;
  chdir(path: string): void;
  analyzePath(path: string): { exists: boolean };
  getStream(fd: number): EmscriptenStream | null;
}

interface EmscriptenStream {
  stream_ops: { read(stream: EmscriptenStream, buffer: Uint8Array, offset: number, length: number, position?: number): number };
}

interface PhpModule {
  FS: EmscriptenFS;
  awaitingInput?: ((value: string | null) => void) | null;
}

const post = (message: CliWorkerMessage) => (self as unknown as Worker).postMessage(message);

self.onmessage = async ({ data }: MessageEvent<CliRunMessage>) => {
  post(await execute(data));
};

async function execute({ request, wasm, libs, interactive, stdin: stdinMemory }: CliRunMessage): Promise<CliResult> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let stdout = "";
  let stderr = "";
  let extensionLoadFailed = false;
  const emit = (stream: "stdout" | "stderr", text: string) => {
    if (!text) return;
    if (text.includes("Unable to load dynamic library")) extensionLoadFailed = true;
    if (interactive) post({ type: "output", stream, text });
    else if (stream === "stdout") stdout += text;
    else stderr += text;
  };

  // 出力は改行ごと、入力待ちの前、終了時にまとめて送る。
  const sinks = (["stdout", "stderr"] as const).map((stream) => {
    const bytes: number[] = [];
    const streamDecoder = new TextDecoder();
    return {
      push(byte: number) {
        bytes.push(byte & 0xff);
        if (byte === 10) this.flush();
      },
      flush() {
        if (!bytes.length) return;
        emit(stream, streamDecoder.decode(Uint8Array.from(bytes.splice(0)), { stream: true }));
      },
      end() {
        this.flush();
        emit(stream, streamDecoder.decode());
      },
    };
  });
  const [outSink, errSink] = sinks;
  const flushOutput = () => sinks.forEach((sink) => sink.flush());

  // Emscripten の内部エラー（共有ライブラリの読み込み失敗など）は console.error に出る。拡張が読めなかったときの手がかりにする。
  const runtimeLog: string[] = [];
  const originalError = console.error;
  console.error = (...values: unknown[]) => {
    if (runtimeLog.length < 20) runtimeLog.push(values.map((value) => (value instanceof Error ? value.stack ?? value.message : String(value))).join(" ").slice(0, 500));
  };
  let exitCode = 1;
  const changed: RuntimeFile[] = [];
  const deleted: string[] = [];
  const restoreFetch = serveLibraries(libs);
  try {
    const ini = Object.entries(request.ini).map(([key, value]) => `${key}=${value}`).join("\n");
    const php = new PhpCliWeb({
      version: request.version as "8.3" | "8.4" | "8.5",
      // このビルドは Module.wasmBinary を読まないので、instantiateWasm でバイト列から直接組み立てる。
      instantiateWasm: (imports: WebAssembly.Imports, done: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void) => {
        WebAssembly.instantiate(wasm as BufferSource, imports).then(
          ({ instance, module }) => done(instance, module),
          (error) => { throw error; },
        );
        return {};
      },
      sharedLibs: libs.map((lib) => ({ name: lib.name, url: LIBRARY_ORIGIN + encodeURIComponent(lib.name), ini: lib.ini })),
      ini,
      stdout: (byte: number) => outSink.push(byte),
      stderr: (byte: number) => errSink.push(byte),
    });
    const module = (await php.binary) as unknown as PhpModule;
    const fs = module.FS;

    // 実行前のファイルを書き出す。
    const originals = new Map<string, Uint8Array>();
    for (const file of request.files) {
      makeDirectories(fs, file.path.slice(0, file.path.lastIndexOf("/")));
      fs.writeFile(file.path, file.data);
      originals.set(file.path, file.data);
    }
    makeDirectories(fs, request.cwd);
    fs.chdir(request.cwd);

    // 標準入力。パイプ・リダイレクトの内容を先に読ませ、尽きたら端末に行を要求する。
    const control = stdinMemory ? new Int32Array(stdinMemory, 0, 4) : undefined;
    const shared = stdinMemory ? new Uint8Array(stdinMemory, STDIN_CONTROL_BYTES) : undefined;
    let pending: Uint8Array = encoder.encode(request.stdin);
    let eof = false;
    let warned = false;
    let replyLine: ((line: string | null) => void) | undefined;
    const append = (bytes: Uint8Array) => {
      const joined = new Uint8Array(pending.length + bytes.length);
      joined.set(pending);
      joined.set(bytes, pending.length);
      pending = joined;
    };
    /** 共有メモリ経由で、ホストが端末から読んだ行を待つ。Workerを止めて待つので、取り消しは Worker の破棄で行う。 */
    const waitForHost = () => {
      Atomics.store(control!, 0, 0);
      flushOutput();
      post({ type: "stdin" });
      Atomics.wait(control!, 0, 0);
      if (Atomics.load(control!, 0) === 2) {
        eof = true;
        return;
      }
      append(shared!.slice(0, Atomics.load(control!, 1)));
    };
    const stdin = fs.getStream(0);
    if (stdin) {
      // 既定のstdinは、たまっている入力を返したあとすぐEOFになる。入力を待てるよう、読み取りを差し替える。
      stdin.stream_ops = {
        ...stdin.stream_ops,
        read(_stream, buffer, offset, length) {
          if (!pending.length && !eof) {
            if (control) {
              waitForHost();
            } else {
              eof = true;
              if (interactive && !warned) {
                warned = true;
                emit("stderr", "likephp: STDIN cannot wait for terminal input in this browser (SharedArrayBuffer is unavailable). Use readline(), or pipe the input.\n");
              }
            }
          }
          const count = Math.min(length, pending.length);
          buffer.set(pending.subarray(0, count), offset);
          pending = pending.subarray(count);
          return count;
        },
      };
    }

    /** `readline()` の1行。改行は含めない。EOFでは null。 */
    const readLine = async (): Promise<string | null> => {
      for (;;) {
        const newline = pending.indexOf(10);
        if (newline >= 0) {
          const line = decoder.decode(pending.subarray(0, newline)).replace(/\r$/, "");
          pending = pending.subarray(newline + 1);
          return line;
        }
        if (eof || (!interactive && !control)) {
          eof = true;
          if (!pending.length) return null;
          const line = decoder.decode(pending);
          pending = new Uint8Array(0);
          return line;
        }
        if (control) {
          waitForHost();
        } else {
          flushOutput();
          const line = await new Promise<string | null>((resolve) => {
            replyLine = resolve;
            post({ type: "readline" });
          });
          if (line === null) eof = true;
          else append(encoder.encode(line.replace(/\r?\n$/, "") + "\n"));
        }
      }
    };
    self.onmessage = ({ data }: MessageEvent<{ line: string | null }>) => {
      const resolve = replyLine;
      replyLine = undefined;
      resolve?.(data.line);
    };
    // waitline が `readline()` のたびに送る入力要求。プロンプトは利用者のプログラムの出力として表示する。
    php.addEventListener("stdin-request", (event) => {
      const prompt = (event as CustomEvent<{ prompt: string | null }>).detail?.prompt;
      if (prompt) emit("stdout", prompt);
      void readLine().then((line) => {
        const resolve = module.awaitingInput;
        if (!resolve) return;
        module.awaitingInput = null;
        resolve(line === null ? null : line + "\n");
      });
    });

    const { program, args } = request;
    const flags = program.kind === "script"
      ? ["-f", program.path, "--", ...args]
      : program.kind === "code"
        ? ["-r", program.code, "--", ...args]
        : [...args];
    if (interactive) post({ type: "started" });
    exitCode = Number(await php.run(flags)) || 0;

    // 実行後のファイルを調べる。
    flushOutput();
    const after = new Map<string, Uint8Array>();
    if (fs.analyzePath(WORKSPACE_ROOT).exists) readTree(fs, WORKSPACE_ROOT, after);
    for (const [path, data] of after) {
      const before = originals.get(path);
      if (!before || !sameBytes(before, data)) changed.push({ path, data });
    }
    for (const path of originals.keys()) {
      if (!after.has(path)) deleted.push(path);
    }
  } catch (error) {
    emit("stderr", `likephp: ${error instanceof Error ? error.message : String(error)}\n`);
    exitCode = 1;
  } finally {
    console.error = originalError;
    restoreFetch();
  }
  outSink.end();
  errSink.end();
  if (runtimeLog.length && extensionLoadFailed) {
    emit("stderr", `likephp: runtime log while loading extensions:\n${runtimeLog.map((line) => `  ${line}`).join("\n")}\n`);
  }
  return { stdout, stderr, exitCode, changed, deleted };
}

/** 拡張ライブラリを返す架空のホスト。実在せず、Worker内の fetch だけがこのホストのURLを解釈する。 */
const LIBRARY_ORIGIN = "https://likephp-libs.invalid/";

/**
 * 拡張ライブラリをメモリから返すように、このWorkerの fetch を差し替える。
 * Blob URL で渡すと、VS Code Web のCSP（connect-src）が blob: への接続を塞いで、拡張が読み込めない。
 * 元の fetch を返すので、終わったら戻す。
 */
function serveLibraries(libs: CliRunMessage["libs"]): () => void {
  const files = new Map(libs.map((lib) => [lib.name, lib.data] as const));
  const original = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(LIBRARY_ORIGIN)) return original(input, init);
    const data = files.get(decodeURIComponent(url.slice(LIBRARY_ORIGIN.length)));
    return Promise.resolve(data
      ? new Response(data as BufferSource, { status: 200, headers: { "Content-Type": "application/wasm" } })
      : new Response(null, { status: 404 }));
  }) as typeof fetch;
  return () => { globalThis.fetch = original; };
}

function makeDirectories(fs: EmscriptenFS, path: string): void {
  let current = "";
  for (const part of path.split("/").filter(Boolean)) {
    current += "/" + part;
    if (!fs.analyzePath(current).exists) fs.mkdir(current);
  }
}

function readTree(fs: EmscriptenFS, directory: string, files: Map<string, Uint8Array>): void {
  for (const name of fs.readdir(directory)) {
    if (name === "." || name === "..") continue;
    const path = `${directory}/${name}`;
    let mode: number;
    try {
      mode = fs.stat(path).mode;
    } catch {
      continue;
    }
    if (fs.isDir(mode)) readTree(fs, path, files);
    else if (fs.isFile(mode)) files.set(path, fs.readFile(path));
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}
