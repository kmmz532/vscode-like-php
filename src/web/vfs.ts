// Worker（CLIとCGI）が共有する、Emscriptenの仮想ファイルシステムの操作。
/** Emscriptenの仮想ファイルシステムのうち、使うものだけ。 */
export interface EmscriptenFS {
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

export interface EmscriptenStream {
  stream_ops: { read(stream: EmscriptenStream, buffer: Uint8Array, offset: number, length: number, position?: number): number };
}


/** 拡張ライブラリを返す架空のホスト。実在せず、Worker内の fetch だけがこのホストのURLを解釈する。 */
export const LIBRARY_ORIGIN = "https://likephp-libs.invalid/";

/**
 * 拡張ライブラリをメモリから返すように、このWorkerの fetch を差し替える。
 * Blob URL で渡すと、VS Code Web のCSP（connect-src）が blob: への接続を塞いで、拡張が読み込めない。
 * 元の fetch を返すので、終わったら戻す。
 */
export function serveLibraries(libs: Array<{ name: string; data: Uint8Array }>): () => void {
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

  // CGIのグルーコードは、共有ライブラリを同期XHRで読む。同じ架空のホストのURLだけ、メモリから返す。
  const originalXhr = globalThis.XMLHttpRequest;
  if (originalXhr) {
    class LibraryRequest extends originalXhr {
      private libraryUrl: string | undefined;
      override open(method: string, url: string | URL, ...rest: unknown[]): void {
        const href = String(url);
        this.libraryUrl = href.startsWith(LIBRARY_ORIGIN) ? href : undefined;
        if (!this.libraryUrl) (super.open as (...args: unknown[]) => void)(method, url, ...rest);
      }
      override send(body?: XMLHttpRequestBodyInit | null): void {
        if (!this.libraryUrl) return super.send(body);
        const data = files.get(decodeURIComponent(this.libraryUrl.slice(LIBRARY_ORIGIN.length)));
        if (!data) throw new Error(`Library not found: ${this.libraryUrl}`);
        const bytes = Uint8Array.from(data).buffer;
        Object.defineProperties(this, { response: { value: bytes }, status: { value: 200 }, readyState: { value: 4 } });
      }
    }
    globalThis.XMLHttpRequest = LibraryRequest as typeof XMLHttpRequest;
  }
  return () => {
    globalThis.fetch = original;
    if (originalXhr) globalThis.XMLHttpRequest = originalXhr;
  };
}

export function makeDirectories(fs: EmscriptenFS, path: string): void {
  let current = "";
  for (const part of path.split("/").filter(Boolean)) {
    current += "/" + part;
    if (!fs.analyzePath(current).exists) fs.mkdir(current);
  }
}

export function readTree(fs: EmscriptenFS, directory: string, files: Map<string, Uint8Array>): void {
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

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}
