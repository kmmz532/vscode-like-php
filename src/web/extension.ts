import * as vscode from "vscode";
import { registerCgiPreview } from "./cgi-preview";
import { createCliHost, type CliHost } from "./php-cli";
import { disposeRunTerminals, showRunTerminal } from "./run-terminal";
import { WORKSPACE_ROOT, type CliRequest, type Program } from "./runtime";
import { extensionSettings, iniSettings, phpVersion, syncOptions, timeLimit } from "./settings";
import type { TerminalIO } from "./terminal-io";
import { applyChanges, collectWorkspace, formatSyncNotes, toVirtualPath } from "./workspace-sync";
import type { Result } from "./worker";
// 型だけを参照するため、ビルド結果にはvscode-washのコードを含まない。
import type { WashApi, WashCommand, WashCommandContext } from "../../vscode-wash/src/api";

const usage = "Usage: likephp [options] <script.php> [script arguments...]\n"
  + "       likephp [options] -r <code> [script arguments...]\n"
  + "       likephp -v | -m | --help\n"
  + "Options:\n"
  + "  -d <key=value>    Set a php.ini value (repeatable)\n"
  + "  --php <version>   PHP version to use (see likephp.phpVersion)\n"
  + "  --interactive     Run in the Like-PHP terminal instead of this one\n"
  + "  -r <code>         Run PHP code without <?php ... ?> tags\n"
  + "  -v                Print the PHP version\n"
  + "  -m                List the loaded PHP modules\n";

/** コマンドラインの解析結果。 */
interface Invocation {
  program: Program;
  /** プログラムへの引数。program.kind が flags のときは php 自身のオプション。 */
  args: string[];
  /** program.kind が script のとき、入力されたパス。 */
  script?: string;
  version?: string;
  ini: Record<string, string>;
  interactive: boolean;
}

function parseArguments(args: string[]): Invocation | { error: string } | { help: true } {
  const invocation: Invocation = { program: { kind: "flags" }, args: [], ini: {}, interactive: false };
  let index = 0;
  const value = (option: string): string | undefined => args[++index] ?? undefined;
  for (; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "-v" || arg === "-m") return { ...invocation, program: { kind: "flags" }, args: [arg] };
    if (arg === "--interactive") {
      invocation.interactive = true;
    } else if (arg === "-r") {
      const code = value(arg);
      if (code === undefined) return { error: "Option -r requires code." };
      return { ...invocation, program: { kind: "code", code }, args: args.slice(index + 1) };
    } else if (arg === "--php" || arg.startsWith("--php=")) {
      const version = arg === "--php" ? value(arg) : arg.slice("--php=".length);
      if (!version) return { error: "Option --php requires a version." };
      invocation.version = version;
    } else if (arg === "-d" || (arg.startsWith("-d") && arg.length > 2)) {
      const setting = arg === "-d" ? value(arg) : arg.slice(2);
      const separator = setting?.indexOf("=") ?? -1;
      const key = setting === undefined ? "" : separator < 0 ? setting : setting.slice(0, separator);
      if (!/^[A-Za-z0-9_.]+$/.test(key)) return { error: `Invalid php.ini setting: ${setting ?? ""}` };
      invocation.ini[key] = separator < 0 ? "1" : setting!.slice(separator + 1).replace(/[\r\n]+/g, " ");
    } else if (arg === "--") {
      index++;
      break;
    } else if (arg.startsWith("-") && arg !== "-") {
      return { error: `Unknown option: ${arg}` };
    } else {
      break;
    }
  }
  const [script, ...rest] = args.slice(index);
  if (script === undefined) return { error: "" };
  return { ...invocation, program: { kind: "script", path: script }, script, args: rest };
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const asset = async (name: string) => await vscode.workspace.fs.readFile(vscode.Uri.joinPath(context.extensionUri, "dist/web", name));
  const host: CliHost = createCliHost(asset);
  registerCgiPreview(context, asset, host.manifest);

  interface PhpRun {
    program: Program;
    args: string[];
    /** 実行するスクリプトの場所。設定とワークスペースの決定に使う。 */
    uri?: vscode.Uri;
    /** カレントディレクトリにするフォルダー。 */
    cwd?: vscode.Uri;
    version?: string;
    ini?: Record<string, string>;
    stdin?: string;
    useUnsavedEdits?: boolean;
  }

  /** ワークスペースを仮想ファイルシステムへ送り、PHPを実行し、変更を書き戻す。 */
  const execute = async (run: PhpRun, signal?: AbortSignal, io?: TerminalIO): Promise<Result> => {
    const anchor = run.uri ?? run.cwd;
    const folder = anchor && vscode.workspace.getWorkspaceFolder(anchor);
    if (run.uri && !folder) throw new Error("Script must be in a workspace folder.");
    const options = syncOptions(anchor);
    const collected = folder
      ? await collectWorkspace(folder, { ...options, signal, useUnsavedEdits: run.useUnsavedEdits, required: run.uri ? [run.uri] : [] })
      : { files: [], skipped: [] };
    const program: Program = run.program.kind === "script" && run.uri && folder
      ? { kind: "script", path: toVirtualPath(folder, run.uri)! }
      : run.program;
    const request: CliRequest = {
      version: run.version ?? phpVersion(anchor),
      program,
      args: run.args,
      stdin: run.stdin ?? "",
      cwd: (folder && run.cwd && toVirtualPath(folder, run.cwd)) || WORKSPACE_ROOT,
      ini: { ...iniSettings(anchor), ...run.ini },
      extensions: extensionSettings(anchor),
      files: collected.files,
    };
    const result = await host.runCli(request, signal, io, timeLimit());
    // 中断や時間切れでは到達しない。書き戻しに失敗してもプログラムの結果は返す。
    const warnings = folder ? await applyChanges(folder, result, signal) : [];
    return { stdout: result.stdout, stderr: result.stderr + formatSyncNotes(collected.skipped, warnings), exitCode: result.exitCode };
  };

  // ---- エディターの ▶ 実行と停止 ----
  const editorRuns = new Map<string, AbortController>();
  const activeKey = () => {
    const document = vscode.window.activeTextEditor?.document;
    return document?.languageId === "php" && !document.isUntitled ? document.uri.toString() : undefined;
  };
  const updateRunContext = () => {
    const key = activeKey();
    void vscode.commands.executeCommand("setContext", "likephp.editorRunActive", key !== undefined && editorRuns.has(key));
  };
  const runModes = [
    { id: "cli", label: "Run in Terminal (CLI)", command: "likephp.runActiveFile" },
    { id: "web", label: "Web Preview", command: "likephp.previewActiveFile" },
  ] as const;
  type RunMode = (typeof runModes)[number]["id"];
  let selectedMode: RunMode = context.workspaceState.get("runMode") === "web" ? "web" : "cli";
  const updateRunModeContext = () => {
    void vscode.commands.executeCommand("setContext", "likephp.webRunMode", selectedMode === "web");
  };
  const runMode = (mode: RunMode, key: string) => {
    if (mode === "cli" && editorRuns.has(key)) return;
    const action = runModes.find(({ id }) => id === mode);
    if (action) return vscode.commands.executeCommand(action.command);
  };
  updateRunModeContext();
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(updateRunContext),
    vscode.commands.registerCommand("likephp.runSelectedMode", () => {
      const key = activeKey();
      if (key !== undefined) return runMode(selectedMode, key);
    }),
    vscode.commands.registerCommand("likephp.chooseRunMode", async () => {
      const key = activeKey();
      if (key === undefined) return;
      const choice = await vscode.window.showQuickPick(
        runModes.map((mode) => ({ ...mode, description: mode.id === selectedMode ? "Current default" : undefined })),
        { placeHolder: "Choose how to run this PHP file" },
      );
      if (!choice || activeKey() !== key) return;
      selectedMode = choice.id;
      updateRunModeContext();
      await context.workspaceState.update("runMode", selectedMode);
      if (activeKey() === key) await runMode(selectedMode, key);
    }),
    vscode.commands.registerCommand("likephp.stopRun", () => {
      const key = activeKey();
      if (key !== undefined) editorRuns.get(key)?.abort();
    }),
    { dispose() { disposeRunTerminals(); } },
  );
  updateRunContext();

  context.subscriptions.push(vscode.commands.registerCommand("likephp.runActiveFile", () => {
    const document = vscode.window.activeTextEditor?.document;
    if (!document || document.languageId !== "php" || document.isUntitled || !vscode.workspace.getWorkspaceFolder(document.uri)) {
      void vscode.window.showWarningMessage("Open a PHP file in the workspace to run it with Like-PHP.");
      return;
    }
    // 同じファイルの実行中に押したときは、止めて最新の内容で実行し直す。
    const key = document.uri.toString();
    editorRuns.get(key)?.abort();
    const name = document.uri.path.split("/").pop() ?? "main.php";
    const controller = new AbortController();
    editorRuns.set(key, controller);
    updateRunContext();
    const complete = () => {
      if (editorRuns.get(key) === controller) editorRuns.delete(key);
      updateRunContext();
    };
    try {
      void showRunTerminal(name, async (signal, io) => {
        try {
          return await execute({
            program: { kind: "script", path: "" },
            args: [],
            uri: document.uri,
            cwd: vscode.Uri.joinPath(document.uri, ".."),
            useUnsavedEdits: true,
          }, signal, io);
        } catch (error) {
          return failure(error);
        }
      }, controller, key).then(complete);
    } catch (error) {
      complete();
      throw error;
    }
  }));

  // ---- Wash のコマンド ----
  const command: WashCommand = {
    name: "likephp",
    description: "Run PHP with Like-PHP",
    complete: (args, ctx) => completeLikephp(args, ctx),
    async run(args, ctx) {
      const { stdin, signal, terminal } = ctx;
      const parsed = parseArguments(args);
      if ("help" in parsed) return { stdout: usage, stderr: "", exitCode: 0 };
      if ("error" in parsed) return { stdout: "", stderr: parsed.error ? `likephp: ${parsed.error}\n${usage}` : usage, exitCode: 2 };
      try {
        const cwd = ctx.toUri(ctx.cwd);
        const run: PhpRun = {
          program: parsed.program,
          args: parsed.args,
          cwd: cwd && vscode.workspace.getWorkspaceFolder(cwd) ? cwd : undefined,
          version: parsed.version,
          ini: parsed.ini,
          stdin,
        };
        if (parsed.script !== undefined) {
          const uri = ctx.toUri(parsed.script);
          if (!uri || !vscode.workspace.getWorkspaceFolder(uri)) throw new Error(`Specify a path in a workspace folder: ${parsed.script}`);
          run.uri = uri;
          run.args = [...parsed.args];
        }
        if (parsed.interactive) {
          if (run.uri === undefined && parsed.program.kind === "script") throw new Error("--interactive requires a script.");
          if (run.uri) await vscode.workspace.fs.stat(run.uri);
          const label = parsed.script ?? "php";
          void showRunTerminal(label, (runSignal, io) => execute({ ...run, stdin: "" }, runSignal, io).catch(failure),
            undefined, run.uri?.toString() ?? label);
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        return await execute(run, signal, terminal);
      } catch (error) {
        return failure(error);
      }
    },
  };

  let washCommands: vscode.Disposable[] | undefined;
  const unregisterWash = () => {
    for (const registration of washCommands ?? []) registration.dispose();
    washCommands = undefined;
  };
  const syncWash = async () => {
    const wash = vscode.extensions.getExtension<WashApi>("kmmz1127.vscode-wash");
    if (!wash) {
      unregisterWash();
      return;
    }
    if (washCommands) return;
    const registrations: vscode.Disposable[] = [];
    washCommands = registrations;
    try {
      const api = await wash.activate();
      if (washCommands !== registrations) return;
      registrations.push(api.registerCommand(command));
      try {
        registrations.push(api.registerAlias("php", () =>
          vscode.workspace.getConfiguration("likephp").get("phpAlias", true) ? "likephp" : undefined,
        ));
      } catch {
        // 既存の別名や、別のPHP実行環境のコマンドを尊重する。
      }
    } catch (error) {
      if (washCommands !== registrations) return;
      unregisterWash();
      console.warn("Like-PHP could not register its Wash commands.", error);
    }
  };
  context.subscriptions.push(vscode.extensions.onDidChange(() => { void syncWash(); }), { dispose: unregisterWash });
  await syncWash();
}

const OPTIONS = ["-d", "--php", "--interactive", "-r", "-v", "-m", "--help"];
const PHP_FILES = /\.(php|phtml|inc|php\d?)$/i;

/** likephp の引数の補完。オプションとPHPファイルを候補にする。 */
async function completeLikephp(args: string[], ctx: WashCommandContext): Promise<string[]> {
  const word = args.at(-1) ?? "";
  if (word.startsWith("-")) return OPTIONS.filter((name) => name.startsWith(word));
  const slash = word.lastIndexOf("/");
  const directory = word.slice(0, slash + 1);
  const prefix = word.slice(slash + 1);
  const options = args.length === 1 ? OPTIONS.filter((name) => name.startsWith(word)) : [];
  try {
    const entries = await ctx.fs.readDirectory(directory || ".");
    const files = entries
      .filter(([name, type]) => name.startsWith(prefix) && !name.startsWith(".") && (type === "directory" || PHP_FILES.test(name)))
      .map(([name, type]) => directory + name + (type === "directory" ? "/" : ""));
    return [...options, ...files];
  } catch {
    return options;
  }
}

function failure(error: unknown): Result {
  return { stdout: "", stderr: `likephp: ${error instanceof Error ? error.message : String(error)}\n`, exitCode: 1 };
}
