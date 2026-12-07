# Like-PHP 基本設計

[要件定義](requirements.md)

Like-Cの構成を土台にして、コンパイラ部分をphp-wasmに置き換える。Wash連携、実行用ターミナル、Worker管理、停止処理は共通の考え方を使う。

この文書は、php-wasm 0.2.0（`php-wasm`、`php-cli-wasm`、`php-cgi-wasm`）の型定義とREADMEを読み、Chromium上で実機確認した結果を反映している。確認できていない部分は「未確認の事項」にまとめた。

## 全体構成

```
Washターミナル ─ likephp ──┐
エディターの ▶ ────────────┼─▶ extension.ts ─▶ php-cli.ts（ホスト）─▶ php-cli Worker（CLI）
コマンドパレット(serve) ───┘        │                              └▶ php-cgi Worker（CGI）※第2段階
                                    ├─ workspace-sync.ts（ワークスペース ⇄ 仮想ファイルシステム）
                                    ├─ run-terminal.ts（実行用ターミナル）
                                    └─ preview.ts（webview）◀─ メッセージ橋渡し ─▶ php-cgi Worker ※第2段階
```

`src/web/extension.ts` は `extensionDependencies` ではなく `vscode.extensions.getExtension("kmmz1127.vscode-wash")` で任意連携する。Washがあれば `registerCommand` で `likephp` を、`registerAlias` で `php`（設定 `likephp.phpAlias` で切り替え）を登録し、なければエディターとコマンドパレットの操作だけを提供する。

## ランタイム契約

`src/web/runtime.ts` に契約を置く。php-wasmの具体的なクラスと呼び出しは `php-cli-worker.ts`（と第2段階の `php-cgi-worker.ts`）に閉じ込め、`extension.ts` はこの契約の型だけを使う。ホスト側の `php-cli.ts` は `vscode` に依存しないので、ブラウザ上の単体テスト（`scripts/runtime-test.mjs`）でもそのまま使える。

- `createCliHost(asset)`: 資材の読み込み関数を受け取り、`manifest()` と `runCli(request, signal?, io?, timeLimit?)` を持つホストを返す。
- `CliRequest`: `{ version, program, args, stdin, cwd, ini, extensions, files }`。`program` は `script`（仮想ファイルシステム上のパス）、`code`（`php -r`）、`flags`（`-v`、`-m` など、phpのオプションそのまま）のいずれか。`files` は実行前に書き出すファイル。
- `CliResult`: `{ stdout, stderr, exitCode, changed, deleted }`。`changed` は実行前と内容が変わったファイルと新しいファイル、`deleted` は実行中に削除されたファイル。
- `io`（`TerminalIO`）があれば、出力を逐次 `io.write` へ流し、入力待ちのときに `io.readLine` で行を読む。なければ出力は結果にまとめて返す。これはWashの `WashTerminal` と同じ形で、Washの `ctx.terminal` をそのまま渡せる。
- 第2段階の `startServer(options)`: `{ docroot, files, ini, router }` で起動し、`handle(request)` を持つサーバーを返す。

## php-wasmについて確認したこと

### Workerでの構築と出力の取得

- `php-cli-wasm/PhpCliWeb` の `new PhpCliWeb({ version, sharedLibs, ini, stdout, stderr })` で構築し、`await php.binary` で初期化の完了を待ち、`php.run(flags)` で実行する。`run` はphpコマンドのフラグ配列を取り、終了コードを返す。
- 出力は `stdout` と `stderr` にバイト単位のコールバックを渡して受け取る。文字化けを避けるため、改行ごとと入力待ちの前、終了時にまとめてデコードする。
- このビルドはメインスレッド向けで、初期化時に `document` と `window` を参照する（EmscriptenのHTMLイベント用の表）。Workerには無いため、参照だけ通る空のスタブを `worker-shim.ts` で先に置く。PHPの実行にDOMは使わない。
- このビルドは `Module.wasmBinary` を読まない。WASMのバイト列は `instantiateWasm` フックで `WebAssembly.instantiate` に直接渡す。これでWASMのURL解決とネットワーク取得が不要になる（拡張機能の資材は `workspace.fs` で読む）。
- Workerはコマンドごとに起動して破棄する。中断は `Worker.terminate()`。無限ループ中のWorkerを `terminate` すると、ブラウザが強制終了するまで約2秒かかり、その間は次のWorkerの起動も遅れる（Chromiumで確認。拡張機能の側では避けられない）。

### 仮想ファイルシステム

Emscriptenの `FS`（`php.binary` の結果の `FS`）をそのまま使える。`mkdir`、`writeFile`、`readFile`、`readdir`、`stat`、`chdir`、`analyzePath` を使っている。ワークスペースは `/workspace` に置く。マウント（`mount`）は使わず、実行前に書き出して実行後に差分を読む方式にした（次節）。

### 対話入力

- php-wasmの対話入力（waitline）は `readline()` だけを対象にする。Asyncifyで実行を止め、`stdin-request` イベントで入力を要求し、`module.awaitingInput` を解決して再開する。`fgets(STDIN)`、`fscanf(STDIN)`、`stream_get_line` は止まらず、入力が尽きるとEOFを返す。
- `fgets(STDIN)` でも入力待ちにするため、標準入力（fd 0）の `stream_ops.read` を差し替える。入力が尽きたときは、ホストへ要求を送り、`SharedArrayBuffer` と `Atomics.wait` でWorkerを止めて、端末から読んだ行を共有メモリ経由で受け取る。`readline()` も同じ入力の置き場（`pending`）から読むので、両者を混ぜても行が欠けない。
- `SharedArrayBuffer` にはcross-origin isolationが必要で、環境によっては使えない（`vscode-test-web` は `--coi` で有効にできる）。使えない環境では `readline()` だけが入力を待ち、`fgets(STDIN)` はパイプとリダイレクトの入力を読んだあとEOFになる。そのとき実行用ターミナルへ、1回だけ理由と回避方法を表示する。
- 入力待ちの間は実行時間に数えない。時間の計測は、Workerが「PHPの実行を始めた」と通知したときから始める（WASMの読み込みは数えない）。
- パイプやリダイレクトの入力（`request.stdin`）は先に読ませ、尽きてから端末に行を要求する。なお、PHPの標準入力は8KB単位で先読みするため、パイプの入力を `fgets(STDIN)` で読んだあとに `readline()` を呼んでも、先読み済みの行は読めない（php-cli本家と同じ挙動）。

### 拡張モジュール

- 拡張は `sharedLibs` に、WASMの共有ライブラリを `{ name, url, ini }` で渡して読み込む。`url` はBlob URLにはしない。VS Code for the Web のCSP（`connect-src`）が `blob:` への接続を塞ぎ、dlopenの同期XHRが失敗して拡張が読み込めないためである（CIで判明した）。代わりに架空のホスト（`https://likephp-libs.invalid/`）のURLを渡し、Worker内の `fetch` を実行中だけ差し替えて、メモリ上のバイト列を返す。`scripts/runtime-test.mjs` も同じ方針のCSPヘッダを付けて検証する。ライブラリはパッケージ `php-wasm-<name>` の `index.mjs` の `getLibs({ phpVersion })` で列挙できる。
- `xml`、`simplexml`、`dom` は `libxml2.so` が先に必要なので、`php-wasm-libxml` を先に並べる。`src/web/extensions.json` の依存の順序がそのままロード順になる。
- 同梱する拡張は、mbstring、sqlite3（pdo_sqliteを含む）、zlib、iconv、openssl、phar、yaml、zip、xml、simplexml、dom。既定で有効にはせず、`likephp.extensions` に書いたものだけを実行ごとに読み込む。読み込むと起動が遅くなる（拡張とライブラリ合計で、PHP 8.4で約19 MB）。
- 同梱するPHPの版は8.3、8.4、8.5。8.0〜8.2は配布物にあるが、大きさを抑えるために同梱しない（`LIKEPHP_VERSIONS` で変えてビルドできる）。

### 資材の大きさ

| 資材 | 大きさ |
|---|---|
| `php-8.3-cli.wasm`、`php-8.4-cli.wasm`、`php-8.5-cli.wasm` | 約12 MB、13 MB、16 MB |
| `php-cli.js`（Worker本体と3版のグルー） | 約5.5 MB |
| `ext/<版>/`（拡張すべて） | 8.4で約19 MB。3版の合計で約31 MB |
| `dist/web` 合計 | 約96 MB |

初回の実行まで読み込まない。同じ版の2回目以降は、読み込み済みの資材を使い回す。PHPの起動は、ウォームな状態で1回あたり約0.3秒（Chromium、`-r 'echo 1;'`）。

## CLIの実行経路

1. `likephp main.php arg` で、`extension.ts` が引数を解析する。オプションは `-d key=value`（複数可）、`--php <版>`、`--interactive`、`-r <コード>`、`-v`、`-m`、`--help`。
2. 実行するファイルのあるワークスペースのフォルダーを `workspace-sync.ts` で読み、`/workspace` に書き出す要求にまとめる。エディターの実行では、開いているドキュメントの未保存の内容を使う。
3. `php-cli.ts` がCLI用Workerを起動し、実行する。標準出力・標準エラー・終了コードを返す。
4. 実行後の変更をワークスペースへ書き戻す。結果は実行用ターミナル（`run-terminal.ts`、Like-Cと同じ作り）か、Washのターミナルに返す。

カレントディレクトリは、Washの `cwd` が指すワークスペース内のフォルダー（`/workspace/...`）。ワークスペースの外では `/workspace`。

### ファイルシステムの同期

php-wasmの仮想ファイルシステムとワークスペースは別物なので、次のように同期する。

- 実行前: 対象のワークスペースのフォルダー全体を `/workspace` に書き出す。除外パターン（`likephp.workspaceSync.exclude`。既定は `.git`、`node_modules`）、1ファイルの上限（`maxFileSize`、既定2 MiB）、合計の上限（`maxTotalSize`、既定64 MiB）、ファイル数の上限（20000）を設ける。`/` を含まないパターンはどの階層の名前にも一致し、`*`、`**`、`?` を使える。上限で書き出さなかったファイルは、実行後にまとめて警告する。実行するスクリプト自体は、除外や上限にかかっても必ず書き出す。
- 実行後: 実行前と内容が変わったファイル、新しくできたファイル、削除されたファイルだけを `workspace.fs` へ反映する。書き込みに失敗した場合（読み取り専用のワークスペースなど）は、プログラムの終了コードは変えずに、`likephp: <path>: could not write ...` を標準エラーに追記する。エディターに未保存の変更があるファイルは上書きしない。
- 実行中の書き込みは即時には反映せず、実行の終了時にまとめて反映する。中断や時間切れのときは反映しない。
- 読み込みは同時8本までに抑える。

### 時間制限と中断

`likephp.timeLimit`（秒）は、PHPの実行を始めてからの時間。入力待ちは数えない。中断（Ctrl+C、停止ボタン、ターミナルを閉じる）は、Workerを破棄する。入力待ちで止まっているWorker（`Atomics.wait` 中）も、破棄で終わる。

## CGIのプレビュー

第2段階。下の確認結果を前提に、実装時に再確認する。

### Service Workerを使わない

php-cgi-wasmの標準的な使い方はService Workerでリクエストを受ける形。しかしVS Codeのwebviewの中では、拡張機能が独自のService Workerを登録できない（webviewはVS Code自身のService Workerを使っていて、オリジンも異なる）。またWeb版にはlocalhostがないので、Simple Browserでも見られない。そのため、webviewとWorkerをメッセージでつなぐ。

### php-cgi-wasmの呼び方（Nodeで確認）

- `PhpCgiBase.prototype.request` に、fetchの `Request` をそのまま渡すと、Service Workerなしで応答（`Response`）が得られる。`PhpCgiNode.request` は `IncomingMessage` を期待するので使わず、`PhpCgiBase.prototype.request.call(php, new Request(...))` を呼ぶ。
- Cookieの保管庫（`Set-Cookie` を受けて次のリクエストに付ける仕組み）が組み込まれている。拡張機能側にCookie置き場を作る必要はない。
- `refresh()` は仮想ファイルシステムを作り直す。作り直しのあとでファイルを再配置できるよう、ファイルの書き出しは `loadInit` に置く。設定は `persist: false`、`staticCacheTime: 0`、`dynamicCacheTime: 0` にする。
- リクエストの本体は `POST` のときだけ読まれる。
- ブラウザのWorkerの中での動作は、まだ確認していない。

### 橋渡しの方式

1. 拡張機能が `WebviewPanel` を作り、プレビュー用のHTMLを表示する。プレビュー用HTMLの外枠は固定で、PHPの出力は `<iframe srcdoc>` に入れて表示する。
2. 外枠のスクリプトが、iframe内のリンクのクリックとフォーム送信を横取りし、`{ method, path, headers, body }` を `postMessage` で拡張機能へ送る。
3. 拡張機能が CGI Worker の `handle` を呼び、応答を外枠へ返す。外枠が新しい `srcdoc` を差し替える。
4. HTMLの `<link>`、`<script src>`、`<img>` などの相対URLは、応答を返す前に拡張機能側で解決する。CSS、JS、画像は `data:` URLまたは `asWebviewUri` のURLへ書き換える。書き換えの対象はプレビュー設定で絞れるようにする。
5. `fetch` と `XMLHttpRequest` は、外枠から注入したスクリプトで同じ橋渡しへ差し替える。

この方式の限界は次のとおり。実装前に実機で確認する。

- iframeの `srcdoc` の中では、ページのURLが外枠のものになる。`location` を前提にしたコードは動かない場合がある。注入スクリプトで、仮想のURLを返すようにして吸収する。
- `Set-Cookie` はブラウザのCookieに入らないが、php-cgi-wasmのCookie保管庫が保持する。プレビューを閉じると消える。
- 大きなレスポンス、ストリーミング、WebSocketは対象外とする。

### サーバーのライフサイクル

- サーバーはフォルダー単位で管理し、実行中のサーバーはステータスバーに表示する。
- ファイルの保存を検知したら、変更ファイルを仮想ファイルシステムへ反映し、設定が有効ならプレビューを再読み込みする。
- 拡張機能の終了時にすべてのWorkerを破棄する。

## 設定

名前空間は `likephp` とする。

| 設定 | 既定値 | 内容 |
|---|---|---|
| `likephp.phpVersion` | `8.4` | 使用するPHPの版（8.3、8.4、8.5）。フォルダーごとに設定できる。`--php` で一時的に上書きできる。 |
| `likephp.ini` | `{}` | `php.ini` の項目。`-d` で上書きできる。 |
| `likephp.extensions` | `[]` | 追加で有効にする拡張。 |
| `likephp.timeLimit` | `0` | 実行を打ち切る秒数。入力待ちの時間は数えない。0は無制限。 |
| `likephp.runTerminal` | `shared` | Like-Cと同じ。 |
| `likephp.clearPreviousOutput` | `true` | Like-Cと同じ。 |
| `likephp.preserveFocus` | `false` | Like-Cと同じ。 |
| `likephp.phpAlias` | `true` | Washで `php` を `likephp` の別名にする。 |
| `likephp.workspaceSync.exclude` | `[".git", "node_modules"]` | 仮想ファイルシステムへ渡さないパス。 |
| `likephp.workspaceSync.maxFileSize` | `2097152` | 1ファイルの上限（バイト）。0は無制限。 |
| `likephp.workspaceSync.maxTotalSize` | `67108864` | 合計の上限（バイト）。0は無制限。 |
| `likephp.server.docroot` | `"."` | CGIのドキュメントルート。（第2段階） |
| `likephp.server.router` | `null` | すべてのリクエストを受けるルーターファイル。（第2段階） |
| `likephp.server.autoReload` | `true` | 保存時にプレビューを更新する。（第2段階） |

## ビルドと検証

- `package.json` の構成はLike-Cに合わせ、`browser: ./dist/web/extension.js`、esbuildで拡張本体とWorkerをバンドルする。Workerのバンドルでは `import.meta.url` を固定のURLに置き換える（`scripts/build-runner.mjs`）。WASMは `dist/web/` に `php-<版>-cli.wasm` としてコピーし、バイト列で読んで `instantiateWasm` へ渡す。
- `npm run typecheck`。
- `npm run test:runtime`: ローカルのChromiumで、ホストとWorkerを `vscode` なしで動かす。出力、引数、終了コード、標準入力、ファイル同期、拡張、版、対話入力、中断、時間制限を、cross-origin isolationの有無の両方で確認する（`CHROMIUM_PATH` で実行ファイルを指定できる）。
- `npm run test:web`: `@vscode/test-web` でWashターミナルから `likephp` を実行して出力を確認する。`npm run test:web:standalone` はWashなしでエディターの実行と停止を確認する。VS Code Web本体をダウンロードできる環境が必要。
- CGIはwebviewの橋渡しを除いた `handle` 単体のテストと、サンプルプロジェクトでの手動確認を行う。

## 実装の順序

1. 雛形（`package.json`、esbuild、Wash連携、実行用ターミナル）。Like-Cからの流用。（完了）
2. CLI Worker（`likephp file`、引数、標準入力、終了コード、ファイル同期）。（完了）
3. エディターの実行ボタンと停止、設定。（完了）
4. 対話入力。（完了。`readline()` はどの環境でも、`fgets(STDIN)` は `SharedArrayBuffer` がある環境で動く）
5. CGI Workerと `handle` 単体の動作。
6. webviewの橋渡し、プレビュー、再読み込み。
7. READMEと配布（Marketplace、Open VSX）、`THIRD_PARTY_NOTICES`。（READMEと `THIRD_PARTY_NOTICES` は作成済み）

## ライセンスの適用範囲

- `php-wasm`、`php-cli-wasm`、`php-cgi-wasm` と、拡張のパッケージ（`php-wasm-*`）は、どれも `(Apache-2.0 OR GPL-2.0-only)` のデュアルライセンス（`package.json` の `license`、`NOTICE`）。利用者はどちらか一方を選べる。同梱のファイルは `LICENSE`（Apache-2.0）と `LICENSE-GPL`（GPL-2.0）。
- Like-PHPはこれらのコードとWASMを再配布するが、GPL-2.0を選ぶと、配布物全体にGPLの条件がかかる。Like-PHPのソースコードはMITなので、**Apache-2.0を選ぶ**。Apache-2.0はMITと両立し、`NOTICE` と、変更したときの表示を守れば再配布できる。
- WASMに含まれるPHP本体とライブラリ（libxml2、SQLite、zlib、libzip、oniguruma、OpenSSL、libyaml、libiconv）は、それぞれ別のライセンス。`THIRD_PARTY_NOTICES` に一覧する。libiconvはLGPLなので、共有ライブラリ（`libiconv.so`）のまま同梱し、差し替えられる形にしている。含まれるライブラリの版までは、同梱物からは確認していない。

## 未確認の事項

- ブラウザのWorkerの中での `php-cgi-wasm`（`PhpCgiBase.request` の直接呼び出し）。Nodeでの動作だけを確認した。
- `vscode-test-web` による結合テスト（`npm run test:web`、`test:web:standalone`）。この開発環境ではVS Code Web本体を取得できず、実行していない。テストコードと型だけを確認している。
- vscode.dev、github.devなどの実環境で、`SharedArrayBuffer` を使えるか。使えない場合の `fgets(STDIN)` は、パイプとリダイレクトだけに対応する。
- 8.5より新しい版、8.2以前の版の動作。
- 同梱するライブラリ（libxml2など）の正確な版とライセンスの全文。
