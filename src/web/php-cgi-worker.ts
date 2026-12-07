import "./worker-shim";
// php-cgi-wasm を動かすWorker。プレビューを開いている間、フォルダーごとに1つ動かす。
// Service Worker は使わず、ホストから受けたリクエストを PhpCgiBase.request に直接渡す。
import { PhpCgiWebBase } from "php-cgi-wasm/PhpCgiWebBase";
// @ts-expect-error ビルドが、同梱するPHPの版のグルーコードへ差し替える（scripts/build-runner.mjs）。
import * as glue from "php-cgi-glue";
import type { CgiHostMessage, CgiInitMessage, CgiRequestMessage, CgiResponse, CgiWorkerMessage, RuntimeFile } from "./runtime";
import { LIBRARY_ORIGIN, makeDirectories, readTree, sameBytes, serveLibraries, type EmscriptenFS } from "./vfs";

const post = (message: CgiWorkerMessage) => (self as unknown as Worker).postMessage(message);

// php-cgi-wasm はエラーを console に出す。利用者に見える形でホストへ流す。
for (const level of ["warn", "error"] as const) {
  console[level] = (...values: unknown[]) => post({ type: "log", text: values.map((value) => (value instanceof Error ? value.stack ?? value.message : String(value))).join(" ") });
}

interface Runtime {
  FS: EmscriptenFS & { unlink(path: string): void };
}

let php: PhpCgiWebBase | undefined;
let fs: EmscriptenFS & { unlink(path: string): void } | undefined;
/** 前回の同期の時点でのファイル。リクエストで変わったものだけをホストへ返すために使う。 */
let known = new Map<string, Uint8Array>();
let queue: Promise<void> = Promise.resolve();

self.onmessage = ({ data }: MessageEvent<CgiHostMessage>) => {
  queue = queue.then(() => handle(data)).catch((error) => {
    post({ type: "error", id: data.type === "request" ? data.id : undefined, message: error instanceof Error ? error.message : String(error) });
  });
};

async function handle(message: CgiHostMessage): Promise<void> {
  if (message.type === "init") return initialize(message);
  if (!php || !fs) throw new Error("The server is not initialized.");
  if (message.type === "sync") {
    for (const file of message.files) writeFile(file);
    for (const path of message.deleted) {
      if (fs.analyzePath(path).exists) fs.unlink(path);
      known.delete(path);
    }
    return;
  }
  return serve(message);
}

async function initialize(init: CgiInitMessage): Promise<void> {
  // PHPはリクエストごとに起動し、そのたびに拡張を読み込む。Workerを閉じるまで、差し替えたままにする。
  serveLibraries(init.libs);
  {
    const ini = Object.entries(init.ini).map(([key, value]) => `${key}=${value}`).join("\n");
    const router = init.router ? init.router.replace(/^\/+/, "") : undefined;
    php = new PhpCgiWebBase(Promise.resolve(wrapGlue(init.wasm)) as never, {
      version: init.version,
      docroot: init.docroot,
      persist: false,
      staticFS: true,
      staticCacheTime: 0,
      dynamicCacheTime: 0,
      // ルーターがないとき、見つからないリクエストは notFound の404になる（存在しないファイル名を置く）。
      entrypoint: router ?? ".likephp-no-router",
      // 標準のURLの接頭辞（/php-wasm）を使わず、URLのパスをそのままドキュメントルートからの相対パスにする。
      rewrite: (path: string) => ({ scriptName: path, path }),
      notFound: () => "404 Not Found",
      sharedLibs: init.libs.map((lib) => ({ name: lib.name, url: LIBRARY_ORIGIN + encodeURIComponent(lib.name), ini: lib.ini })),
      ini,
    } as unknown as ConstructorParameters<typeof PhpCgiWebBase>[1]);
    const module = (await php.binary) as unknown as Runtime;
    fs = module.FS;
    // php-cgi-wasm はCookieの保管に /config を使う。永続化しないので、ただのディレクトリでよい。
    makeDirectories(fs, "/config");
    makeDirectories(fs, init.docroot);
    for (const file of init.files) writeFile(file);
    post({ type: "ready" });
  }
}

/** グルーコードの既定の読み込み先を使わず、渡されたWASMのバイト列で初期化する。 */
function wrapGlue(wasm: Uint8Array) {
  const factory = (glue as { default: (args: object) => Promise<unknown> }).default;
  return {
    default: (args: object) => factory({
      ...args,
      instantiateWasm: (imports: WebAssembly.Imports, done: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void) => {
        WebAssembly.instantiate(wasm as BufferSource, imports).then(({ instance, module }) => done(instance, module), (error) => { throw error; });
        return {};
      },
    }),
  };
}

function writeFile(file: RuntimeFile): void {
  if (!fs) return;
  makeDirectories(fs, file.path.slice(0, file.path.lastIndexOf("/")));
  fs.writeFile(file.path, file.data);
  known.set(file.path, file.data);
}

async function serve(message: CgiRequestMessage): Promise<void> {
  if (!php || !fs) return;
  const headers = new Headers(message.headers);
  const method = message.method.toUpperCase();
  const hasBody = message.body && method !== "GET" && method !== "HEAD";
  const request = new Request(`http://localhost${message.path}`, {
    method,
    headers,
    body: hasBody ? (message.body as BufferSource) : undefined,
  });
  const result = await php.request(request as never);
  const response = await toResponse(result);

  // リクエストの間に変わったファイルを、ホストへ返す。
  const after = new Map<string, Uint8Array>();
  for (const root of new Set([...known.keys()].map(topDirectory))) {
    if (fs.analyzePath(root).exists) readTree(fs, root, after);
  }
  const changed: RuntimeFile[] = [];
  const deleted: string[] = [];
  for (const [path, data] of after) {
    const before = known.get(path);
    if (!before || !sameBytes(before, data)) changed.push({ path, data });
  }
  for (const path of known.keys()) if (!after.has(path)) deleted.push(path);
  known = after;
  post({ type: "response", id: message.id, response, changed, deleted });
}

function topDirectory(path: string): string {
  return "/" + path.split("/").filter(Boolean)[0];
}

async function toResponse(result: Response | string | undefined): Promise<CgiResponse> {
  if (result === undefined) return { status: 404, statusText: "Not Found", headers: [["Content-Type", "text/plain"]], body: new TextEncoder().encode("Not Found") };
  if (typeof result === "string") return { status: 200, statusText: "OK", headers: [["Content-Type", "text/html; charset=utf-8"]], body: new TextEncoder().encode(result) };
  const headers: Array<[string, string]> = [];
  result.headers.forEach((value, name) => headers.push([name, value]));
  return { status: result.status, statusText: result.statusText, headers, body: new Uint8Array(await result.arrayBuffer()) };
}
