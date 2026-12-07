# Like-PHP

[English](README.md) | [日本語](README.ja.md)

A VS Code for the Web extension that runs PHP in the browser with [php-wasm](https://github.com/seanmorris/php-wasm). You do not need a local PHP or web server. Use it from the editor's run button or from the [Wash](https://github.com/kmmz532/vscode-wash) terminal.

The CLI is supported today. The CGI server and preview are under development (see the [design](docs/design.md)).

## Usage

Running from the editor works with Like-PHP alone. Install [Wash](https://github.com/kmmz532/vscode-wash) as well to use the `likephp` command in its terminal.

1. Open a workspace and open [sample/input.php](sample/input.php).
2. Choose ▶ **Run PHP File** at the top right of the editor. With Wash, open a terminal with **Wash: Open Terminal** and run `likephp sample/input.php` (or `php sample/input.php`).
3. When `Name:` appears, type a value and press Enter.

The run button also runs unsaved edits of a workspace file. ■ **Stop PHP Run** interrupts a run. In an interactive terminal, Ctrl+C interrupts and Ctrl+D ends input.

## Wash commands

| Command | What it does |
| --- | --- |
| `likephp main.php a b` | Runs `main.php` and passes `a` and `b` in `$argv`. |
| `echo 50 \| likephp main.php` | Passes standard input from a pipe. Redirected input works too. |
| `likephp -r 'echo 1 + 1;'` | Runs code directly. |
| `likephp -d memory_limit=64M main.php` | Runs with `php.ini` values (repeatable). |
| `likephp --php 8.3 main.php` | Runs with a specific PHP version. |
| `likephp --interactive main.php` | Opens a separate Like-PHP terminal for interactive input. |
| `likephp -v`, `likephp -m` | Prints the PHP version, or the loaded modules. |

With a Wash that supports alias registration, `php` is registered as an alias of `likephp` when the name is unused. Run `unalias php` to remove it from the current terminal. Set `likephp.phpAlias` to `false` to disable it in new terminals.

## Reading and writing files

Before a run, the workspace folder that contains the script is copied into PHP's virtual file system (`/workspace`). PHP can read other files with `require` or `file_get_contents`. Changes made with `file_put_contents`, `unlink` and so on are written back to the workspace when the run ends. Nothing is written back if the run is interrupted.

- `.git` and `node_modules` are not copied by default (`likephp.workspaceSync.exclude`).
- Files over 2 MiB, and files beyond a 64 MiB total, are not copied. Skipped files are reported after the run (`likephp.workspaceSync.maxFileSize`, `maxTotalSize`).
- Files with unsaved changes in the editor are not overwritten by a run.
- Files that cannot be written back (for example in a read-only workspace) are reported as warnings.

## Settings

Search for **Like-PHP** in VS Code settings, or edit `.vscode/settings.json`. With several folders open, the settings of the folder that contains the script apply.

| Setting | Default | Description |
| --- | --- | --- |
| `likephp.phpVersion` | `8.4` | PHP version: `8.3`, `8.4` or `8.5`. |
| `likephp.ini` | `{}` | `php.ini` values, for example `{ "memory_limit": "256M", "display_errors": "1" }`. |
| `likephp.extensions` | `[]` | Extensions to enable: `mbstring`, `sqlite3`, `zlib`, `iconv`, `openssl`, `phar`, `yaml`, `zip`, `xml`, `simplexml`, `dom`. Loading them slows startup. |
| `likephp.timeLimit` | `0` | Stops a program after this many seconds. Time spent waiting for input is not counted. `0` means no limit. |
| `likephp.runTerminal` | `shared` | `shared` reuses one Like-PHP terminal and opens another only when all are busy. `perFile` uses one terminal per file. |
| `likephp.clearPreviousOutput` | `true` | Clears the previous output when ▶ reuses a terminal. |
| `likephp.preserveFocus` | `false` | Keeps focus in the editor after ▶. |
| `likephp.phpAlias` | `true` | Registers `php` as a Wash alias of `likephp`. |
| `likephp.workspaceSync.exclude` | `[".git", "node_modules"]` | Paths not copied to PHP. Supports `*`, `**` and `?`. |
| `likephp.workspaceSync.maxFileSize` | `2097152` | Largest file copied to PHP, in bytes. `0` means no limit. |
| `likephp.workspaceSync.maxTotalSize` | `67108864` | Largest total copied to PHP, in bytes. `0` means no limit. |

## Limitations

- `readline()` reads from the terminal in every environment. Waiting for input in `fgets(STDIN)` needs a browser with `SharedArrayBuffer` (cross-origin isolation). Elsewhere, pass input with a pipe or a redirect.
- PHP starts anew for every run. Variables and sessions do not persist across runs.
- Right after you stop an infinite loop, the browser may delay the next run by about 2 seconds.
- Network database connections, sockets and spawning processes are not available (browser limits).
- The PHP assets are about 96 MB when unpacked and load on the first run.

## Running in development

From the root of the Like-PHP repository:

```sh
git submodule update --init
npm --prefix vscode-wash ci
npm --prefix vscode-wash run build
npm ci
npm run web
```

`npm run typecheck` checks types. `npm run test:runtime` drives the worker directly in a local Chromium (set `CHROMIUM_PATH` to choose the executable). `npm run test:web` and `npm run test:web:standalone` start VS Code for the Web. See also the [requirements](docs/requirements.md) and the [design](docs/design.md).

## Bug reports and feature requests

Include your browser version, the command or action you ran, and a short PHP snippet that reproduces the problem. [Like-PHP Issues](https://github.com/kmmz532/vscode-like-php/issues)

## License

[MIT](LICENSE). php-wasm is dual licensed (Apache-2.0 or GPL-2.0); Like-PHP uses it under Apache-2.0. The bundled PHP and extension libraries keep their upstream licenses. See [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).
