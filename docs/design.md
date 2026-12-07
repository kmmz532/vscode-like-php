# Like-PHP 基本設計

[要件定義](requirements.md)

Like-Cの構成を土台にして、コンパイラ部分をphp-wasmに置き換える。Wash連携、実行用ターミナル、Worker管理、停止処理は共通の考え方を使う。

## 全体構成

```
Washターミナル ─ likephp ──┐
エディターの ▶ ────────────┼─▶ extension.ts ─▶ ランタイム契約 ─▶ php-cli Worker（CLI）
コマンドパレット(serve) ───┘        │                          └▶ php-cgi Worker（CGI）
                                    ├─ run-terminal.ts（実行用ターミナル）
                                    └─ preview.ts（webview）◀─ メッセージ橋渡し ─▶ php-cgi Worker
```

`src/web/extension.ts` は `extensionDependencies` ではなく `vscode.extensions.getExtension("kmmz1127.vscode-wash")` で任意連携する。Washがあれば `registerCommand` で `likephp` を登録し、なければエディターとコマンドパレットの操作だけを提供する。

## ランタイム契約

`src/web/runtime.ts` に契約を置く。php-wasmの具体的なクラスと呼び出しは `php-cli-worker.ts` と `php-cgi-worker.ts` に閉じ込める。

- `runCli(request, signal, io?)`: `{ code | file, argv, stdin, files, ini }` を受け取り、`{ stdout, stderr, exitCode }` を返す。`io` があれば出力を逐次ターミナルへ流し、入力待ちのときに行を要求する。
- `startServer(options)`: `{ docroot, files, ini, router }` で起動し、`handle(request)` を持つサーバーを返す。`handle` は `{ method, path, headers, body }` を受け取り `{ status, headers, body }` を返す。

## CLIの実行経路

1. `likephp main.php arg` で、`extension.ts` が入力ファイルを `workspace.fs` で読む。エディターの実行では、開いているドキュメントの未保存の内容を使う。
2. 実行するファイルと同じフォルダー以下のファイル（および `include` で参照されうるプロジェクト全体）をphp-wasmの仮想ファイルシステムへ渡す。
3. CLI用Workerで実行し、標準出力・標準エラー・終了コードを返す。
4. 結果は `run-terminal.ts` と同じ作りの実行用ターミナルに表示する。Washから実行したときはWashのターミナルへ返す。

Workerはコマンドごとに起動して破棄する（Like-Cの実行用Workerと同じ）。中断は `AbortSignal` を受けてWorkerを終了する。

### ファイルシステムの同期

php-wasmの仮想ファイルシステムとワークスペースは別物なので、次のように同期する。

- 実行前: 対象フォルダーのファイルを仮想ファイルシステムの `/workspace` に書き出す。サイズ上限と除外パターン（`.git`、`node_modules` など）を設定で指定できる。
- 実行後: 実行前と内容が変わったファイル、新しくできたファイルだけを `workspace.fs` へ書き戻す。読み取り専用のワークスペースには書き戻さず、警告を表示する。
- 実行中の書き込みはワークスペースへ即時には反映しない。実行の終了時にまとめて反映する。

### 対話入力

Like-Cは実行を一時停止するJSPIを使っている。PHPでは、php-wasmの対話入力の仕組み（waitlineという行入力の拡張）が使えるかを最初に確認する。使えない場合は次の順で代替する。

1. 実行を中断して入力を取り、スクリプトを最初から再実行する方式は採らない（副作用が重複するため）。
2. JSPIが使える環境では、Like-Cと同じくJSPIで入力待ちを実装する。
3. どちらも使えない環境では、パイプとリダイレクトの入力だけを許可し、対話入力は「未対応」と表示する。

## CGIのプレビュー

### Service Workerを使わない

php-cgi-wasmの標準的な使い方はService Workerでリクエストを受ける形。しかしVS Codeのwebviewの中では、拡張機能が独自のService Workerを登録できない（webviewはVS Code自身のService Workerを使っていて、オリジンも異なる）。またWeb版にはlocalhostがないので、Simple Browserでも見られない。そのため、webviewとWorkerをメッセージでつなぐ。

### 橋渡しの方式

1. 拡張機能が `WebviewPanel` を作り、プレビュー用のHTMLを表示する。プレビュー用HTMLの外枠は固定で、PHPの出力は `<iframe srcdoc>` に入れて表示する。
2. 外枠のスクリプトが、iframe内のリンクのクリックとフォーム送信を横取りし、`{ method, path, headers, body }` を `postMessage` で拡張機能へ送る。
3. 拡張機能が CGI Worker の `handle` を呼び、応答を外枠へ返す。外枠が新しい `srcdoc` を差し替える。
4. HTMLの `<link>`、`<script src>`、`<img>` などの相対URLは、応答を返す前に拡張機能側で解決する。CSS、JS、画像は `data:` URLまたは `asWebviewUri` のURLへ書き換える。書き換えの対象はプレビュー設定で絞れるようにする。
5. `fetch` と `XMLHttpRequest` は、外枠から注入したスクリプトで同じ橋渡しへ差し替える。

この方式の限界は次のとおり。実装前に実機で確認する。

- iframeの `srcdoc` の中では、ページのURLが外枠のものになる。`location` を前提にしたコードは動かない場合がある。注入スクリプトで、仮想のURLを返すようにして吸収する。
- `Set-Cookie` はブラウザのCookieに入らないので、拡張機能側のCookie置き場で保持する。プレビューを閉じると消える。
- 大きなレスポンス、ストリーミング、WebSocketは対象外とする。

### サーバーのライフサイクル

- サーバーはフォルダー単位で管理し、実行中のサーバーはステータスバーに表示する。
- ファイルの保存を検知したら、変更ファイルを仮想ファイルシステムへ反映し、設定が有効ならプレビューを再読み込みする。
- 拡張機能の終了時にすべてのWorkerを破棄する。

## 設定

名前空間は `likephp` とする。

| 設定 | 既定値 | 内容 |
|---|---|---|
| `likephp.phpVersion` | `8.4` | 使用するPHPの版。 |
| `likephp.ini` | `{}` | `php.ini` の項目。 |
| `likephp.extensions` | `[]` | 追加で有効にする拡張。 |
| `likephp.timeLimit` | `0` | 実行を打ち切る秒数。入力待ちの時間は数えない。0は無制限。 |
| `likephp.runTerminal` | `shared` | Like-Cと同じ。 |
| `likephp.clearPreviousOutput` | `true` | Like-Cと同じ。 |
| `likephp.preserveFocus` | `false` | Like-Cと同じ。 |
| `likephp.workspaceSync.exclude` | `[".git", "node_modules"]` | 仮想ファイルシステムへ渡さないパス。 |
| `likephp.server.docroot` | `"."` | CGIのドキュメントルート。 |
| `likephp.server.router` | `null` | すべてのリクエストを受けるルーターファイル。 |
| `likephp.server.autoReload` | `true` | 保存時にプレビューを更新する。 |

## ビルドと検証

- `package.json` の構成はLike-Cに合わせ、`browser: ./dist/web/extension.js`、esbuildで拡張本体と2つのWorkerをバンドルする。php-wasmのWASMとデータファイルは `dist/web/` へコピーして、初回実行時に読み込む。
- Workerのバンドルでは `import.meta.url` の扱いをLike-Cの `build-runner.mjs` と同様に固定する。
- `npm run typecheck`、`npm run test:web`（`@vscode/test-web` でWashターミナルから `likephp` を実行して出力を確認）を用意する。
- CGIはwebviewの橋渡しを除いた `handle` 単体のテストと、サンプルプロジェクトでの手動確認を行う。

## 実装の順序

1. 雛形（`package.json`、esbuild、Wash連携、実行用ターミナル）。Like-Cからの流用。
2. CLI Worker（`likephp file`、引数、標準入力、終了コード、ファイル同期）。
3. エディターの実行ボタンと停止、設定。
4. 対話入力。
5. CGI Workerと `handle` 単体の動作。
6. webviewの橋渡し、プレビュー、再読み込み。
7. READMEと配布（Marketplace、Open VSX）、`THIRD_PARTY_NOTICES`。

## 未確認の事項

php-wasmのAPIは未確認で、実装時にパッケージの型定義と実機で確かめる。

- Worker内での `php-cli-wasm` の構築方法と、出力・エラーの受け取り方。
- 仮想ファイルシステムの読み書きAPI（`writeFile`、`readFile`、`readdir` など）と、マウントの可否。
- 対話入力（waitline）をWeb版のCLIで使えるか。
- `php-cgi-wasm` を、Service Workerなしで直接リクエストを渡して呼べるか。
- 拡張モジュールを実行時に読み込めるか、読み込むときの資材の大きさ。
- Apache-2.0とGPL-2.0のライセンスファイルの適用範囲。
