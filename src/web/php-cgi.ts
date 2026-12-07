// CGI Worker のホスト側。プレビューの間だけ動くWorkerを管理し、リクエストを1件ずつ渡す。
// vscode に依存しないので、ブラウザ上の単体テスト（scripts/runtime-test.mjs）からも使う。
import type { CgiHostMessage, CgiInitMessage, CgiResponse, CgiWorkerMessage, RuntimeFile, RuntimeManifest } from "./runtime";
import { createWorker, type WorkerHandle } from "./worker";

export interface CgiOptions {
  version: string;
  docroot: string;
  router: string | null;
  ini: Record<string, string>;
  extensions: string[];
  files: RuntimeFile[];
}

export interface CgiRequest {
  method: string;
  /** `/index.php?x=1` のように、クエリを含むパス。 */
  path: string;
  headers: Array<[string, string]>;
  body: Uint8Array | null;
}

export interface CgiResult {
  response: CgiResponse;
  /** リクエストでPHPが書いた、または変えたファイル。 */
  changed: RuntimeFile[];
  deleted: string[];
}

export interface CgiServer {
  /** 1件のリクエストを処理する。前のリクエストが終わるまで待つ。 */
  request(request: CgiRequest): Promise<CgiResult>;
  /** エディターでの変更を、サーバーの仮想ファイルシステムへ反映する。 */
  sync(files: RuntimeFile[], deleted: string[]): void;
  dispose(): void;
}

export async function startCgiServer(
  load: (name: string) => Promise<Uint8Array>,
  manifest: RuntimeManifest,
  options: CgiOptions,
  onLog: (text: string) => void = () => undefined,
): Promise<CgiServer> {
  if (!manifest.versions.includes(options.version)) {
    throw new Error(`PHP ${options.version} is not bundled with Like-PHP. Available: ${manifest.versions.join(", ")}.`);
  }
  const libs: CgiInitMessage["libs"] = [];
  for (const extension of options.extensions) {
    const entries = manifest.extensions[options.version]?.[extension];
    if (!entries) throw new Error(`Unknown PHP extension: ${extension}`);
    for (const entry of entries) {
      if (libs.some((lib) => lib.name === entry.name)) continue;
      libs.push({ name: entry.name, data: await load(entry.file), ini: entry.ini });
    }
  }
  const [wasm, script] = await Promise.all([load(`php-${options.version}-cgi.wasm`), load(`php-cgi-${options.version}.js`)]);
  const handle: WorkerHandle = createWorker(script);
  const { worker } = handle;

  const pending = new Map<number, { resolve: (result: CgiResult) => void; reject: (error: Error) => void }>();
  let ready: { resolve: () => void; reject: (error: Error) => void } | undefined;
  let nextId = 1;
  let disposed = false;
  const failAll = (error: Error) => {
    ready?.reject(error);
    ready = undefined;
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  };
  worker.onmessage = ({ data }: MessageEvent<CgiWorkerMessage>) => {
    if (data.type === "ready") {
      ready?.resolve();
      ready = undefined;
    } else if (data.type === "log") {
      onLog(data.text);
    } else if (data.type === "error") {
      const error = new Error(data.message);
      if (data.id !== undefined) {
        pending.get(data.id)?.reject(error);
        pending.delete(data.id);
      } else failAll(error);
    } else {
      pending.get(data.id)?.resolve({ response: data.response, changed: data.changed, deleted: data.deleted });
      pending.delete(data.id);
    }
  };
  worker.onerror = (event) => failAll(new Error(event.message || "The PHP server stopped."));

  const send = (message: CgiHostMessage) => worker.postMessage(message);
  await new Promise<void>((resolve, reject) => {
    ready = { resolve, reject };
    send({ type: "init", version: options.version, wasm, libs, files: options.files, docroot: options.docroot, router: options.router, ini: options.ini });
  }).catch((error) => {
    handle.dispose();
    throw error;
  });

  return {
    request(request) {
      if (disposed) return Promise.reject(new Error("The PHP server is stopped."));
      const id = nextId++;
      return new Promise<CgiResult>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        send({ type: "request", id, ...request });
      });
    },
    sync(files, deleted) {
      if (!disposed) send({ type: "sync", files, deleted });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      failAll(new Error("The PHP server is stopped."));
      handle.dispose();
    },
  };
}
