// ランタイム契約。php-wasmの具体的なクラスと呼び出しは php-cli-worker.ts に閉じ込め、
// 拡張機能本体（extension.ts）はこのファイルの型だけを通してランタイムを使う。
import type { Result } from "./worker";

/** PHPの仮想ファイルシステム上のファイル。path は `/workspace/...` の絶対パス。 */
export interface RuntimeFile {
  path: string;
  data: Uint8Array;
}

/** 実行するプログラム。script は仮想ファイルシステム上のパス、code は `php -r` に渡すコード。 */
export type Program = { kind: "script"; path: string } | { kind: "code"; code: string } | { kind: "flags" };

export interface CliRequest {
  /** PHPの版。同梱している版だけを指定できる。 */
  version: string;
  program: Program;
  /** プログラムへ渡す引数（`$argv[1]` 以降）。program.kind が flags のときは php 自身のオプション。 */
  args: string[];
  /** パイプまたはリダイレクトで渡す標準入力。 */
  stdin: string;
  /** 実行時のカレントディレクトリ（仮想ファイルシステム上のパス）。 */
  cwd: string;
  /** php.ini の項目。 */
  ini: Record<string, string>;
  /** 追加で読み込む拡張。 */
  extensions: string[];
  /** 実行前に書き出すファイル。 */
  files: RuntimeFile[];
}

export interface CliResult extends Result {
  /** 実行前と内容が変わったファイルと、新しくできたファイル。 */
  changed: RuntimeFile[];
  /** 実行前にあって、実行中に削除されたファイルのパス。 */
  deleted: string[];
}

/** 仮想ファイルシステムでワークスペースを置く場所。 */
export const WORKSPACE_ROOT = "/workspace";

/** ビルドが `dist/web/extensions.json` に書き出す、同梱資材の一覧。 */
export interface RuntimeManifest {
  /** 同梱しているPHPの版。 */
  versions: string[];
  /** 版ごと、拡張ごとの共有ライブラリ。file は dist/web からの相対パス。 */
  extensions: Record<string, Record<string, Array<{ name: string; file: string; ini: boolean }>>>;
}

/** Workerを起動するときに1回だけ送るメッセージ。 */
export interface CliRunMessage {
  request: CliRequest;
  wasm: Uint8Array;
  libs: Array<{ name: string; data: Uint8Array; ini: boolean }>;
  /** 出力を逐次送り、入力待ちのときにホストへ行を要求する。 */
  interactive: boolean;
  /** `fgets(STDIN)` などの入力待ちに使う共有メモリ。SharedArrayBuffer が使えるときだけ渡す。 */
  stdin?: SharedArrayBuffer;
}

/** Workerからホストへの途中経過。最終結果は type を持たない CliResult。 */
export type CliWorkerMessage =
  | CliResult
  | { type: "output"; stream: "stdout" | "stderr"; text: string }
  /** wasmの読み込みとファイルの書き出しが終わり、PHPの実行を始める。実行時間の計測はここから。 */
  | { type: "started" }
  /** 標準入力の読み取り待ち。応答は共有メモリへ書く。 */
  | { type: "stdin" }
  /** `readline()` の入力待ち。応答は `{ line }` のメッセージで返す。 */
  | { type: "readline" };

/** 標準入力の共有メモリの形式。control[0]: 0=待機中、1=データあり（control[1] にバイト数）、2=EOF。 */
export const STDIN_CONTROL_BYTES = 16;
export const STDIN_CAPACITY = 64 * 1024;

/** CGI Worker を起動した直後に1回だけ送る初期化メッセージ。 */
export interface CgiInitMessage {
  type: "init";
  /** PHPの版。 */
  version: string;
  wasm: Uint8Array;
  libs: Array<{ name: string; data: Uint8Array; ini: boolean }>;
  /** 起動時に書き出すファイル。 */
  files: RuntimeFile[];
  /** ドキュメントルート（仮想ファイルシステム上のパス）。 */
  docroot: string;
  /** すべてのリクエストを受けるルーターファイル（ドキュメントルートからの相対パス）。 */
  router: string | null;
  ini: Record<string, string>;
}

/** 1回のHTTPリクエスト。path は `/index.php?x=1` のようにクエリを含む。 */
export interface CgiRequestMessage {
  type: "request";
  id: number;
  method: string;
  path: string;
  headers: Array<[string, string]>;
  body: Uint8Array | null;
}

/** 仮想ファイルシステムへ、エディターでの変更を反映する。 */
export interface CgiSyncMessage {
  type: "sync";
  files: RuntimeFile[];
  deleted: string[];
}

export type CgiHostMessage = CgiInitMessage | CgiRequestMessage | CgiSyncMessage;

export interface CgiResponse {
  status: number;
  statusText: string;
  headers: Array<[string, string]>;
  body: Uint8Array;
}

/** CGI Worker からホストへのメッセージ。 */
export type CgiWorkerMessage =
  | { type: "ready" }
  | { type: "error"; id?: number; message: string }
  /** PHPが標準エラーへ書いた内容など、利用者に見せたいログ。 */
  | { type: "log"; text: string }
  | { type: "response"; id: number; response: CgiResponse; changed: RuntimeFile[]; deleted: string[] };
