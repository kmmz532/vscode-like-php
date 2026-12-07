export interface TerminalIO {
  /** 1行を読む。改行を含む。EOFでは null を返す。 */
  readLine(): Promise<string | null>;
  write(text: string): void;
}
