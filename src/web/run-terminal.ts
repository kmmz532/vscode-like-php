import * as vscode from "vscode";
import { TerminalLineInput } from "wash/terminal";
import type { TerminalIO } from "./terminal-io";
import type { Result } from "./worker";

type Run = (signal: AbortSignal, io: TerminalIO) => Promise<Result>;

/** 実行用ターミナル1つ分。実行が終わった後も残し、次の実行で使い回す。 */
class RunSession {
  private readonly output = new vscode.EventEmitter<string>();
  readonly terminal: vscode.Terminal;
  /** 最後に実行した対象。同じ対象を再実行するときに、このターミナルを選ぶ。 */
  key?: string;
  controller?: AbortController;
  finished: Promise<void> = Promise.resolve();
  closed = false;
  private readonly ready: Promise<void>;
  private used = false;
  /** 実行中のプログラムへの行入力。実行ごとに作り直す。 */
  private input?: TerminalLineInput;

  constructor(name: string, onClose: (session: RunSession) => void) {
    let opened!: () => void;
    this.ready = new Promise((resolve) => { opened = resolve; });
    this.terminal = vscode.window.createTerminal({
      name,
      pty: {
        onDidWrite: this.output.event,
        open: () => opened(),
        close: () => {
          this.closed = true;
          this.controller?.abort();
          this.input?.end();
          this.output.dispose();
          opened();
          onClose(this);
        },
        handleInput: (data: string) => this.accept(data),
      },
    });
  }

  get running(): boolean {
    return this.controller !== undefined;
  }

  /** 前の実行が終わるのを待ってから実行する。 */
  start(name: string, run: Run, controller: AbortController, clear: boolean): Promise<void> {
    const previous = this.finished;
    this.controller = controller;
    this.finished = (async () => {
      await previous;
      await this.ready;
      if (this.closed) return;
      const input = new TerminalLineInput((text) => this.write(text));
      this.input = input;
      try {
        if (this.used) this.write(clear ? "\x1b[2J\x1b[3J\x1b[H" : "\n");
        this.used = true;
        this.write(`Running ${name}\n`);
        const result = await run(controller.signal, input);
        if (this.closed) return;
        if (controller.signal.aborted) {
          this.write("\nInterrupted.\n");
          return;
        }
        this.write(result.stdout);
        this.write(result.stderr);
        this.write(`\nExit code: ${result.exitCode}\n`);
      } finally {
        if (this.controller === controller) this.controller = undefined;
        input.end();
      }
    })();
    return this.finished;
  }

  private write(text: string): void {
    if (text && !this.closed) this.output.fire(text.replace(/\r?\n/g, "\r\n"));
  }

  private accept(data: string): void {
    if (!this.controller || this.closed) return;
    if (data.includes("\x03")) {
      this.controller.abort();
      this.input?.end();
      return;
    }
    this.input?.accept(data);
  }
}

const sessions = new Set<RunSession>();

/**
 * 実行用ターミナルでプログラムを実行する。
 * 同じ対象（key）の実行中なら止めて再実行する。`likephp.runTerminal` が `shared` なら空いているターミナルを使い回し、
 * すべて実行中のときだけ新しく作る。`perFile` なら対象ごとに専用のターミナルを使う。
 */
export function showRunTerminal(name: string, run: Run, controller = new AbortController(), key = name): Promise<void> {
  const configuration = vscode.workspace.getConfiguration("likephp");
  const perFile = configuration.get<string>("runTerminal", "shared") === "perFile";
  const clear = configuration.get<boolean>("clearPreviousOutput", true);
  const preserveFocus = configuration.get<boolean>("preserveFocus", false);

  const open = [...sessions].filter((session) => !session.closed);
  const same = open.find((session) => session.key === key);
  let session = same?.running || perFile ? same : same ?? open.find((session) => !session.running);
  same?.controller?.abort();
  if (!session) {
    session = new RunSession(perFile ? `Like-PHP: ${name}` : "Like-PHP", (closed) => sessions.delete(closed));
    sessions.add(session);
  }
  session.key = key;
  const finished = session.start(name, run, controller, clear);
  session.terminal.show(preserveFocus);
  return finished;
}

/** 拡張機能の終了時に、実行中のプログラムを止める。 */
export function disposeRunTerminals(): void {
  for (const session of sessions) session.controller?.abort();
}
