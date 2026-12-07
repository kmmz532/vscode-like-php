import * as vscode from "vscode";

// 入力が空のWashプロンプト。行の書き直しでは「$ 」の後に入力中の文字が続くため区別できる。
const emptyPrompt = /\$ (?:\r\x1b\[\d+C)?$/;
const encode = (source: string) => new TextEncoder().encode(source);
const RUN_TIMEOUT = 90_000;

async function remove(uri: vscode.Uri): Promise<void> {
  try {
    await vscode.workspace.fs.delete(uri, { recursive: true });
  } catch (error) {
    if (!(error instanceof vscode.FileSystemError) || error.code !== "FileNotFound") throw error;
  }
}

async function exists(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}

/** テスト用のPHPファイルを置く。 */
async function writeFixtures(directory: vscode.Uri): Promise<void> {
  const files: Record<string, string> = {
    "hello.php": '<?php $n = trim(fgets(STDIN)); echo "{$argv[1]}: $n\\n";',
    "ask.php": '<?php $name = readline("Name: "); echo "Hello, $name\\n";',
    "write.php": '<?php require __DIR__ . "/lib/message.php"; @mkdir(__DIR__ . "/made"); file_put_contents(__DIR__ . "/made/out.txt", message() . "\\n");',
    "lib/message.php": '<?php function message(): string { return "written by php"; }',
    "delete.php": '<?php unlink(__DIR__ . "/victim.txt"); echo "deleted\\n";',
    "victim.txt": "to be deleted",
    "exit.php": '<?php fwrite(STDERR, "bad\\n"); exit(3);',
    "loop.php": '<?php echo "Loop started\\n"; while (true) {}',
    "ext.php": '<?php echo mb_strtoupper("straße"), "|", (new SQLite3(":memory:"))->querySingle("select 40 + 2"), "\\n";',
    "cwd.php": '<?php echo getcwd(), "\\n";',
    "ini.php": '<?php echo ini_get("memory_limit"), "\\n";',
    "big.dat": "x".repeat(4096),
    "size.php": '<?php echo file_exists(__DIR__ . "/big.dat") ? "big present" : "big skipped", "\\n";',
  };
  for (const [path, source] of Object.entries(files)) {
    const uri = vscode.Uri.joinPath(directory, ...path.split("/"));
    await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, ".."));
    await vscode.workspace.fs.writeFile(uri, encode(source));
  }
}

/** Wash なしで、エディターの ▶ と停止だけを確かめる。 */
export async function runStandalone(): Promise<void> {
  if (vscode.extensions.getExtension("kmmz1127.vscode-wash")) {
    throw new Error("The standalone test must run without Wash.");
  }
  const likePhp = vscode.extensions.getExtension("kmmz1127.vscode-like-php");
  if (!likePhp) throw new Error("Like-PHP was not loaded.");
  await likePhp.activate();
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) throw new Error("The test needs a mounted workspace.");
  const directory = vscode.Uri.joinPath(folder.uri, `likephp-standalone-${Date.now()}`);
  try {
    await writeFixtures(directory);
    await checkEditorRun(vscode.Uri.joinPath(directory, "ask.php"), "Hello, Ada", undefined, 0, [["Name: ", "Ada\r"]]);
    await checkEditorStop(vscode.Uri.joinPath(directory, "loop.php"), "Loop started");
    console.log("LIKE_PHP_STANDALONE_OK");
  } finally {
    await remove(directory);
  }
}

interface Step {
  command: string;
  expected: string;
  input?: Array<[string, string]>;
}

export async function run(): Promise<void> {
  const likePhp = vscode.extensions.all.find((extension) => extension.packageJSON.name === "vscode-like-php");
  if (!likePhp) throw new Error("Like-PHP was not loaded.");
  await likePhp.activate();
  const wash = vscode.extensions.getExtension<{ registerAlias?: unknown }>("kmmz1127.vscode-wash");
  if (!(await wash?.activate())?.registerAlias) throw new Error("Wash alias registration API was not loaded.");
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) throw new Error("The test needs a mounted workspace.");

  const name = `likephp-test-${Date.now()}`;
  const directory = vscode.Uri.joinPath(folder.uri, name);
  const configuration = vscode.workspace.getConfiguration("likephp", directory);
  const previous = ["extensions", "ini", "workspaceSync.maxFileSize"].map((key) => [key, configuration.inspect(key)?.globalValue] as const);
  let terminal: vscode.Terminal | undefined;
  let terminalListener: vscode.Disposable | undefined;
  let outputListener: vscode.Disposable | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let output = "";
  try {
    await writeFixtures(directory);
    await configuration.update("extensions", ["mbstring", "sqlite3"], vscode.ConfigurationTarget.Global);
    await configuration.update("ini", { memory_limit: "96M" }, vscode.ConfigurationTarget.Global);

    const steps: Step[] = [
      { command: `echo 50 | likephp ${name}/hello.php Hello`, expected: "Hello: 50\r\n" },
      { command: `echo 51 | php ${name}/hello.php Alias`, expected: "Alias: 51\r\n" },
      { command: "likephp -v", expected: "PHP 8." },
      { command: "likephp -m", expected: "\r\nmbstring\r\n" },
      { command: `likephp -r 'echo array_sum(array_slice($argv, 1)), "\\n";' 1 2 3`, expected: "6\r\n" },
      { command: `likephp ${name}/ini.php`, expected: "96M\r\n" },
      { command: `likephp -d memory_limit=64M ${name}/ini.php`, expected: "64M\r\n" },
      { command: `likephp ${name}/ext.php`, expected: "STRASSE|42\r\n" },
      { command: `likephp ${name}/cwd.php`, expected: "/workspace/" + name + "\r\n" },
      { command: `likephp ${name}/write.php; cat ${name}/made/out.txt`, expected: "written by php\r\n" },
      { command: `likephp ${name}/delete.php; ls ${name}`, expected: "deleted\r\n" },
      { command: `likephp ${name}/exit.php; echo EXIT:$?`, expected: "\r\nEXIT:3\r\n" },
      { command: `likephp ${name}/missing.php; echo MISSING:$?`, expected: "\r\nMISSING:" },
      { command: `likephp --php 7.4 -r 'echo 1;'; echo VERSION:$?`, expected: "not bundled" },
      { command: `likephp ${name}/ask.php`, expected: "Hello, Ada\r\n", input: [["Name: ", "Ada\r"]] },
      { command: `printf 'Eve\\n' | likephp ${name}/ask.php`, expected: "Hello, Eve\r\n" },
      { command: `likephp ${name}/ask.php`, expected: "Hello, \r\n", input: [["Name: ", "\x04"]] },
      { command: `likephp ${name}/loop.php`, expected: "execution aborted", input: [["Loop started\r\n", "\x03"]] },
      { command: "echo shell-ready", expected: "\r\nshell-ready\r\n" },
      { command: `likephp --help`, expected: "Usage: likephp" },
    ];

    const executed = new Promise<void>((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error(`Like-PHP execution timed out: ${output}`)), 10 * 60_000);
      terminalListener = vscode.window.onDidOpenTerminal((candidate) => {
        if (candidate.name !== "Wash") return;
        terminal = candidate;
        terminalListener?.dispose();
        const pty = (candidate.creationOptions as vscode.ExtensionTerminalOptions).pty;
        let step = -1;
        let sent = 0;
        let received = "";
        outputListener = pty.onDidWrite((data) => {
          output += data;
          received += data;
          const input = steps[step]?.input?.[sent];
          if (input && received.includes(input[0])) {
            sent++;
            pty.handleInput?.(input[1]);
          }
          if (!emptyPrompt.test(data) || step >= steps.length) return;
          if (step >= 0 && !received.includes(steps[step].expected)) {
            reject(new Error(`Like-PHP command failed (${steps[step].command}): ${received}`));
            return;
          }
          step++;
          if (step === steps.length) {
            resolve();
            return;
          }
          received = "";
          sent = 0;
          pty.handleInput?.(steps[step].command);
          pty.handleInput?.("\r");
        });
      });
    });
    await Promise.all([executed, vscode.commands.executeCommand("wash.openTerminal")]);

    // 書き戻しの確認。
    const written = new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(directory, "made", "out.txt")));
    if (written !== "written by php\n") throw new Error(`Unexpected written file: ${JSON.stringify(written)}`);
    if (await exists(vscode.Uri.joinPath(directory, "victim.txt"))) throw new Error("A file deleted by PHP was not deleted in the workspace.");

    // サイズの上限を超えたファイルは、PHPから見えない。
    await configuration.update("workspaceSync.maxFileSize", 1024, vscode.ConfigurationTarget.Global);
    await checkEditorRun(vscode.Uri.joinPath(directory, "size.php"), "big skipped");
    await configuration.update("workspaceSync.maxFileSize", undefined, vscode.ConfigurationTarget.Global);
    await checkEditorRun(vscode.Uri.joinPath(directory, "size.php"), "big present");

    // 保存していない編集内容が実行される。
    const dirty = vscode.Uri.joinPath(directory, "dirty.php");
    await vscode.workspace.fs.writeFile(dirty, encode('<?php echo "saved\\n";'));
    const editor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(dirty));
    await editor.edit((edits) => edits.replace(new vscode.Range(0, 0, editor.document.lineCount, 0), '<?php echo "unsaved\\n";'));
    try {
      await checkEditorRun(dirty, "unsaved");
    } finally {
      await vscode.commands.executeCommand("workbench.action.files.revert");
    }

    await checkEditorRun(vscode.Uri.joinPath(directory, "ask.php"), "Hello, Ada", undefined, 0, [["Name: ", "Ada\r"]]);
    await checkEditorRun(vscode.Uri.joinPath(directory, "exit.php"), "bad", undefined, 3);
    await checkEditorStop(vscode.Uri.joinPath(directory, "loop.php"), "Loop started");
    await checkEditorStop(vscode.Uri.joinPath(directory, "ask.php"), "Name: ");
    await checkTerminalReuse(vscode.Uri.joinPath(directory, "cwd.php"), `/workspace/${name}`);
    if (!terminal) throw new Error("Wash terminal was not opened.");
    const washPty = (terminal.creationOptions as vscode.ExtensionTerminalOptions).pty;
    await checkEditorRun(vscode.Uri.joinPath(directory, "ask.php"), "Hello, Ada", () => {
      washPty.handleInput?.(`likephp --interactive ${name}/ask.php`);
      washPty.handleInput?.("\r");
    }, 0, [["Name: ", "Ada\r"]]);
    await checkDisabledAlias();
    console.log("LIKE_PHP_WEB_OK");
  } finally {
    clearTimeout(timeout);
    terminalListener?.dispose();
    outputListener?.dispose();
    terminal?.dispose();
    for (const [key, value] of previous) await configuration.update(key, value, vscode.ConfigurationTarget.Global);
    await remove(directory);
  }
}

/** `likephp.phpAlias` を切ると、php の別名が使えなくなる。 */
async function checkDisabledAlias(): Promise<void> {
  const config = vscode.workspace.getConfiguration("likephp");
  const previous = config.inspect("phpAlias")?.globalValue;
  await config.update("phpAlias", false, vscode.ConfigurationTarget.Global);
  let listener: vscode.Disposable | undefined;
  let opened: vscode.Disposable | undefined;
  let terminal: vscode.Terminal | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let output = "";
  try {
    await new Promise<void>((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error(`Alias check timed out: ${output}`)), 60_000);
      opened = vscode.window.onDidOpenTerminal((candidate) => {
        if (candidate.name !== "Wash") return;
        terminal = candidate;
        const pty = (candidate.creationOptions as vscode.ExtensionTerminalOptions).pty;
        let sent = false;
        listener = pty.onDidWrite((data) => {
          output += data;
          if (!sent && emptyPrompt.test(data)) {
            sent = true;
            pty.handleInput?.("php -v");
            pty.handleInput?.("\r");
          } else if (sent && output.includes("command not found")) {
            resolve();
          } else if (sent && output.includes("PHP 8.")) {
            reject(new Error("The php alias still worked after disabling likephp.phpAlias."));
          }
        });
      });
      void vscode.commands.executeCommand("wash.openTerminal").then(undefined, reject);
    });
  } finally {
    clearTimeout(timeout);
    opened?.dispose();
    listener?.dispose();
    terminal?.dispose();
    await config.update("phpAlias", previous, vscode.ConfigurationTarget.Global);
  }
}

/** ▶ で実行し、Like-PHP ターミナルの出力と終了コードを確かめる。inputs は [待つ出力, 送る入力] の順。 */
async function checkEditorRun(
  file: vscode.Uri,
  expected: string,
  launch = (): Thenable<unknown> | void => vscode.commands.executeCommand("likephp.runActiveFile"),
  exitCode = 0,
  inputs: Array<[string, string]> = [],
): Promise<void> {
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file));
  let terminal: vscode.Terminal | undefined;
  let terminalListener: vscode.Disposable | undefined;
  let outputListener: vscode.Disposable | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let output = "";
  try {
    const executed = new Promise<void>((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error(`Editor run timed out: ${output}`)), RUN_TIMEOUT);
      terminalListener = vscode.window.onDidOpenTerminal((candidate) => {
        if (!candidate.name.startsWith("Like-PHP")) return;
        terminal = candidate;
        terminalListener?.dispose();
        const pty = (candidate.creationOptions as vscode.ExtensionTerminalOptions).pty;
        let sent = 0;
        outputListener = pty.onDidWrite((data) => {
          output += data;
          const input = inputs[sent];
          if (input && output.includes(input[0])) {
            sent++;
            pty.handleInput?.(input[1]);
          }
          if (!data.includes("Exit code:")) return;
          if (output.includes(expected) && data.includes(`Exit code: ${exitCode}\r\n`)) resolve();
          else reject(new Error(`Editor run failed: ${output}`));
        });
      });
    });
    await Promise.all([executed, launch()]);
  } finally {
    clearTimeout(timeout);
    terminalListener?.dispose();
    outputListener?.dispose();
    terminal?.dispose();
  }
}

/** 実行が終わった後の▶は同じターミナルを使い回し、前回の出力を消してから実行する。 */
async function checkTerminalReuse(file: vscode.Uri, expected: string): Promise<void> {
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file));
  const terminals: vscode.Terminal[] = [];
  let output = "";
  let finished: (() => void) | undefined;
  const listeners: vscode.Disposable[] = [];
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const waitForExit = () => new Promise<void>((resolve, reject) => {
    finished = resolve;
    timeout = setTimeout(() => reject(new Error(`Reused run timed out: ${output}`)), RUN_TIMEOUT);
  });
  try {
    listeners.push(vscode.window.onDidOpenTerminal((candidate) => {
      if (!candidate.name.startsWith("Like-PHP")) return;
      terminals.push(candidate);
      const pty = (candidate.creationOptions as vscode.ExtensionTerminalOptions).pty;
      listeners.push(pty.onDidWrite((data) => {
        output += data;
        if (data.includes("Exit code: 0")) finished?.();
      }));
    }));
    for (let run = 0; run < 2; run++) {
      const exited = waitForExit();
      await vscode.commands.executeCommand("likephp.runActiveFile");
      await exited;
      clearTimeout(timeout);
    }
    if (terminals.length !== 1) throw new Error(`Expected one reused Like-PHP terminal, got ${terminals.length}.`);
    if (!output.includes("\x1b[2J") || output.split(expected).length !== 3) {
      throw new Error(`Reused terminal did not clear and rerun: ${JSON.stringify(output)}`);
    }
  } finally {
    clearTimeout(timeout);
    for (const listener of listeners) listener.dispose();
    for (const terminal of terminals) terminal.dispose();
  }
}

/** ▶ で実行を始め、出力に `when` が出たら停止コマンドで止める。 */
async function checkEditorStop(file: vscode.Uri, when: string): Promise<void> {
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file));
  let terminal: vscode.Terminal | undefined;
  let opened: vscode.Disposable | undefined;
  let listener: vscode.Disposable | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let output = "";
  let stopping = false;
  try {
    const stopped = new Promise<void>((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error(`Editor stop timed out: ${output}`)), RUN_TIMEOUT);
      opened = vscode.window.onDidOpenTerminal((candidate) => {
        if (!candidate.name.startsWith("Like-PHP")) return;
        if (terminal) {
          candidate.dispose();
          reject(new Error("Like-PHP opened a duplicate run."));
          return;
        }
        terminal = candidate;
        const pty = (candidate.creationOptions as vscode.ExtensionTerminalOptions).pty;
        listener = pty.onDidWrite((chunk) => {
          output += chunk;
          if (!stopping && output.includes(when)) {
            stopping = true;
            void vscode.commands.executeCommand("likephp.stopRun").then(undefined, reject);
          }
          if (output.includes("Interrupted.")) resolve();
          else if (output.includes("Exit code:")) reject(new Error(`Run finished instead of stopping: ${output}`));
        });
      });
    });
    await Promise.all([stopped, vscode.commands.executeCommand("likephp.runActiveFile")]);
  } finally {
    clearTimeout(timeout);
    opened?.dispose();
    listener?.dispose();
    terminal?.dispose();
  }
}
