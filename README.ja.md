# Like-PHP

[English](README.md) | [日本語](README.ja.md)

VSCode for WebでPHPを実行する拡張機能です。[php-wasm](https://github.com/seanmorris/php-wasm) を使うので、ローカルにPHPやWebサーバーをインストールする必要はありません。エディターの実行ボタンとWashターミナルから使えます。

現在はCLIの実行に対応しています。CGIサーバーとプレビューは開発中です（[基本設計](docs/design.md)）。

## 使い方

エディターからの実行は Like-PHP 単体で使えます。Wash ターミナルで `likephp` コマンドを使う場合は、[Wash](https://github.com/kmmz532/vscode-wash) もインストールします。

1. ワークスペースを開き、[sample/input.php](sample/input.php) をエディターで開きます。
2. エディター右上の ▶ **Run PHP File** を選びます。Washから使う場合は **Wash: Open Terminal** でターミナルを開き、`likephp sample/input.php`（または `php sample/input.php`）を実行します。
3. `Name:` と表示されたら入力してEnterを押します。

▶は、既存のワークスペースファイルを編集中であれば、未保存の内容も実行します。■ **Stop PHP Run** で中断できます。対話端末ではCtrl+Cで中断、Ctrl+Dで入力を終了します。

## Washのコマンド

| コマンド | 動作 |
| --- | --- |
| `likephp main.php a b` | `main.php` を実行し、`a` と `b` を `$argv` で渡す。 |
| `echo 50 \| likephp main.php` | パイプから標準入力を渡す。ファイルからのリダイレクトも利用できる。 |
| `likephp -r 'echo 1 + 1;'` | コードを直接実行する。 |
| `likephp -d memory_limit=64M main.php` | `php.ini` の項目を指定して実行する（複数指定できる）。 |
| `likephp --php 8.3 main.php` | PHPの版を指定して実行する。 |
| `likephp --interactive main.php` | 対話入力用のLike-PHPターミナルを別に開く。 |
| `likephp -v`、`likephp -m` | PHPの版と、読み込まれているモジュールを表示する。 |

別名登録APIに対応したWashでは、`php` が未使用の場合に `likephp` の別名として登録されます。`unalias php` で現在の端末から解除できます。`likephp.phpAlias` を `false` にすると新規端末で無効になります。

## ファイルの読み書き

実行前に、スクリプトがあるワークスペースのフォルダーを、PHPの仮想ファイルシステム（`/workspace`）へ書き出します。`require` や `file_get_contents` でほかのファイルを読め、`file_put_contents` や `unlink` などの変更は、実行が終わったときにワークスペースへ反映されます。中断した場合は反映しません。

- `.git` と `node_modules` は既定で渡しません（`likephp.workspaceSync.exclude`）。
- 1ファイルが2 MiBを超えるものと、合計が64 MiBを超える分は渡しません。渡さなかったファイルは、実行後に警告します（`likephp.workspaceSync.maxFileSize`、`maxTotalSize`）。
- エディターに未保存の変更があるファイルは、実行結果で上書きしません。
- 読み取り専用のワークスペースなど、書き戻せなかったファイルは警告します。

## 設定

VS Codeの設定で **Like-PHP** を検索するか、`.vscode/settings.json` を編集します。複数フォルダーを開いている場合は、スクリプトの所属フォルダーの設定が使われます。

| 設定 | 既定値 | 内容 |
| --- | --- | --- |
| `likephp.phpVersion` | `8.4` | PHPの版。`8.3`、`8.4`、`8.5` から選べる。 |
| `likephp.ini` | `{}` | `php.ini` の項目。例: `{ "memory_limit": "256M", "display_errors": "1" }` |
| `likephp.extensions` | `[]` | 有効にする拡張。`mbstring`、`sqlite3`、`zlib`、`iconv`、`openssl`、`phar`、`yaml`、`zip`、`xml`、`simplexml`、`dom`。読み込むと起動が遅くなる。 |
| `likephp.timeLimit` | `0` | 指定した秒数でプログラムを停止する。入力待ちの時間は含めない。`0` は上限なし。 |
| `likephp.runTerminal` | `shared` | `shared` はLike-PHPターミナルを1つ使い回し、すべて実行中のときだけ新しく開く。`perFile` はファイルごとにターミナルを使う。 |
| `likephp.clearPreviousOutput` | `true` | ▶ でターミナルを使い回すとき、前回の出力を消去する。 |
| `likephp.preserveFocus` | `false` | ▶ の後もエディターにフォーカスを残す。 |
| `likephp.phpAlias` | `true` | Washで `php` を `likephp` の別名にする。 |
| `likephp.workspaceSync.exclude` | `[".git", "node_modules"]` | PHPへ渡さないパス。`*`、`**`、`?` を使える。 |
| `likephp.workspaceSync.maxFileSize` | `2097152` | PHPへ渡す1ファイルの上限（バイト）。`0` は上限なし。 |
| `likephp.workspaceSync.maxTotalSize` | `67108864` | PHPへ渡す合計の上限（バイト）。`0` は上限なし。 |

## 制約

- `readline()` はどの環境でもターミナルから入力できます。`fgets(STDIN)` で入力待ちになるには、ブラウザが `SharedArrayBuffer`（cross-origin isolation）を使える必要があります。使えない環境では、パイプかリダイレクトで入力を渡してください。
- 実行ごとにPHPを起動します。変数やセッションは実行をまたいで残りません。
- 無限ループを止めた直後は、ブラウザの仕様で次の実行の開始が約2秒遅れることがあります。
- ネットワーク越しのDB接続やソケット通信、プロセスの起動はできません（ブラウザの制約）。
- PHPの資材は展開後に約96 MBで、最初の実行時に読み込みます。

## 開発環境での起動

Like-PHPリポジトリのルートで実行します。

```sh
git submodule update --init
npm --prefix vscode-wash ci
npm --prefix vscode-wash run build
npm ci
npm run web
```

`npm run typecheck` で型を確認できます。`npm run test:runtime` はローカルのChromiumでWorkerを直接動かして確認します（`CHROMIUM_PATH` で実行ファイルを指定できます）。`npm run test:web` と `npm run test:web:standalone` はVS Code Webを起動して確認します。[要件定義](docs/requirements.md)・[基本設計](docs/design.md)も参照してください。

## 不具合報告と機能リクエスト

ブラウザのバージョン、実行したコマンドまたは操作、再現できる短いPHPコードを添えて報告してください。[Like-PHP Issues](https://github.com/kmmz532/vscode-like-php/issues)

## ライセンス

[MIT](LICENSE)。php-wasm（Apache-2.0とGPL-2.0のデュアルライセンスのうち、Apache-2.0を選択）と、PHP本体・拡張のライブラリには、それぞれ上流のライセンスが適用されます。詳細は [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES) を参照してください。
