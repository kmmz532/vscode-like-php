import * as vscode from "vscode";
import extensionCatalog from "./extensions.json";

export const DEFAULT_PHP_VERSION = "8.4";

/** プログラムの実行時間の上限（ミリ秒）。0は上限なし。入力待ちの時間は含めない。 */
export function timeLimit(): number {
  const seconds = vscode.workspace.getConfiguration("likephp").get<number>("timeLimit", 0);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
}

export function phpVersion(uri?: vscode.Uri): string {
  return vscode.workspace.getConfiguration("likephp", uri).get("phpVersion", DEFAULT_PHP_VERSION);
}

/** `likephp.ini` を php.ini の1行ずつ（値は文字列）にする。文字列の値はそのまま書き、引用符は利用者が付ける。 */
export function iniSettings(uri?: vscode.Uri): Record<string, string> {
  const raw = vscode.workspace.getConfiguration("likephp", uri).get<Record<string, unknown>>("ini", {});
  const ini: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw ?? {})) {
    if (!/^[A-Za-z0-9_.]+$/.test(key)) continue;
    if (typeof value === "boolean") ini[key] = value ? "1" : "0";
    else if (typeof value === "number" || typeof value === "string") ini[key] = String(value).replace(/[\r\n]+/g, " ");
  }
  return ini;
}

export function extensionSettings(uri?: vscode.Uri): string[] {
  const names = vscode.workspace.getConfiguration("likephp", uri).get<string[]>("extensions", []);
  return [...new Set((names ?? []).filter((name) => name in extensionCatalog))];
}

export interface SyncOptions {
  exclude: string[];
  maxFileSize: number;
  maxTotalSize: number;
}

export function syncOptions(uri?: vscode.Uri): SyncOptions {
  const configuration = vscode.workspace.getConfiguration("likephp", uri);
  const size = (key: string, fallback: number) => {
    const value = configuration.get<number>(key, fallback);
    return Number.isFinite(value) && value >= 0 ? value : fallback;
  };
  return {
    exclude: configuration.get<string[]>("workspaceSync.exclude", [".git", "node_modules"]),
    maxFileSize: size("workspaceSync.maxFileSize", 2 * 1024 * 1024),
    maxTotalSize: size("workspaceSync.maxTotalSize", 64 * 1024 * 1024),
  };
}
