// ワークスペースとPHPの仮想ファイルシステム（/workspace）の同期。
// 実行前にワークスペースのフォルダーを読んで /workspace に書き出し、実行後に変わったファイルを書き戻す。
import * as vscode from "vscode";
import { WORKSPACE_ROOT, type CliResult, type RuntimeFile } from "./runtime";
import type { SyncOptions } from "./settings";

const MAX_ENTRIES = 20000;
const READ_CONCURRENCY = 8;

export interface CollectedWorkspace {
  files: RuntimeFile[];
  /** 上限や除外ではなく、サイズの制限で書き出さなかったファイル。 */
  skipped: string[];
}

export interface CollectOptions extends SyncOptions {
  /** 保存していないエディターの内容を使う。 */
  useUnsavedEdits?: boolean;
  /** 除外やサイズ制限にかかっても、必ず含めるファイル（実行するスクリプト）。 */
  required?: vscode.Uri[];
  signal?: AbortSignal;
}

/** ワークスペースのフォルダー内の URI を、/workspace からの仮想パスにする。範囲外なら undefined。 */
export function toVirtualPath(folder: vscode.WorkspaceFolder, uri: vscode.Uri): string | undefined {
  if (uri.scheme !== folder.uri.scheme || uri.authority !== folder.uri.authority) return undefined;
  const base = folder.uri.path.endsWith("/") ? folder.uri.path : folder.uri.path + "/";
  if (uri.path === folder.uri.path) return WORKSPACE_ROOT;
  if (!uri.path.startsWith(base)) return undefined;
  return `${WORKSPACE_ROOT}/${uri.path.slice(base.length)}`.replace(/\/$/, "");
}

export function toWorkspaceUri(folder: vscode.WorkspaceFolder, virtualPath: string): vscode.Uri | undefined {
  if (virtualPath !== WORKSPACE_ROOT && !virtualPath.startsWith(WORKSPACE_ROOT + "/")) return undefined;
  const parts = virtualPath.slice(WORKSPACE_ROOT.length).split("/").filter(Boolean);
  if (parts.some((part) => part === "." || part === "..")) return undefined;
  return vscode.Uri.joinPath(folder.uri, ...parts);
}

/** `*`、`**`、`?` を使えるglobを正規表現にする。`/` を含まないパターンは、どの階層の名前にも一致させる。 */
export function globToRegExp(pattern: string): RegExp {
  const anchored = pattern.includes("/");
  // 末尾の `/**` は、そのフォルダー全体を指す。
  const source = pattern.replace(/^\.?\/+/, "").replace(/(?:\/\*\*)?\/*$/, "");
  let expression = "";
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (char === "*") {
      if (source[index + 1] === "*") {
        index++;
        if (source[index + 1] === "/") index++;
        expression += "(?:.*/)?";
      } else {
        expression += "[^/]*";
      }
    } else if (char === "?") {
      expression += "[^/]";
    } else {
      expression += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  // 末尾の `/**` は、その中身すべてに一致する。
  return new RegExp(anchored ? `^${expression}(?:/.*)?$` : `(?:^|/)${expression}(?:/.*)?$`);
}

export function createExcluder(patterns: string[]): (relativePath: string) => boolean {
  const expressions = patterns.filter((pattern) => pattern.trim()).map(globToRegExp);
  return (relativePath) => expressions.some((expression) => expression.test(relativePath));
}

/** 同時に実行する数を制限して、全部の結果を順に返す。 */
async function mapLimit<T, R>(items: T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export async function collectWorkspace(folder: vscode.WorkspaceFolder, options: CollectOptions): Promise<CollectedWorkspace> {
  const { signal, maxFileSize, maxTotalSize, useUnsavedEdits = false } = options;
  const excluded = createExcluder(options.exclude);
  const edits = new Map(useUnsavedEdits
    ? vscode.workspace.textDocuments.filter((doc) => doc.isDirty && !doc.isUntitled).map((doc) => [doc.uri.toString(), doc.getText()] as const)
    : []);

  // 1. 一覧を作る（内容はまだ読まない）。
  const entries: { uri: vscode.Uri; path: string; size: number }[] = [];
  const skipped: string[] = [];
  let seen = 0;
  async function walk(uri: vscode.Uri, relative: string): Promise<void> {
    signal?.throwIfAborted();
    for (const [name, type] of await vscode.workspace.fs.readDirectory(uri)) {
      const childRelative = relative ? `${relative}/${name}` : name;
      if (excluded(childRelative)) continue;
      if (++seen > MAX_ENTRIES) throw new Error("Workspace contains too many files to sync. Add folders to likephp.workspaceSync.exclude.");
      const child = vscode.Uri.joinPath(uri, name);
      if (type & vscode.FileType.Directory) {
        await walk(child, childRelative);
      } else if (type & vscode.FileType.File) {
        const stat = await vscode.workspace.fs.stat(child);
        entries.push({ uri: child, path: `${WORKSPACE_ROOT}/${childRelative}`, size: stat.size });
      }
    }
  }
  await walk(folder.uri, "");

  // 2. サイズの制限をかける。必須のファイルは制限にかからないようにする。
  const requiredPaths = new Set((options.required ?? []).map((uri) => toVirtualPath(folder, uri)).filter((path): path is string => !!path));
  const chosen: typeof entries = [];
  let total = 0;
  for (const entry of entries) {
    const required = requiredPaths.has(entry.path);
    if (!required && maxFileSize > 0 && entry.size > maxFileSize) {
      skipped.push(entry.path);
    } else if (!required && maxTotalSize > 0 && total + entry.size > maxTotalSize) {
      skipped.push(entry.path);
    } else {
      chosen.push(entry);
      total += entry.size;
    }
  }
  for (const uri of options.required ?? []) {
    const path = toVirtualPath(folder, uri);
    if (path && !chosen.some((entry) => entry.path === path)) chosen.push({ uri, path, size: 0 });
  }

  // 3. 並列数を抑えて読む。保存していない編集は、エディターの内容を使う。
  const encoder = new TextEncoder();
  const files = await mapLimit(chosen, READ_CONCURRENCY, async (entry): Promise<RuntimeFile> => {
    signal?.throwIfAborted();
    const edit = edits.get(entry.uri.toString());
    return { path: entry.path, data: edit === undefined ? await vscode.workspace.fs.readFile(entry.uri) : encoder.encode(edit) };
  });
  return { files, skipped };
}

/** 実行後の変更をワークスペースに書き戻す。書けなかったものは、理由を警告として返す。 */
export async function applyChanges(folder: vscode.WorkspaceFolder, result: CliResult, signal?: AbortSignal): Promise<string[]> {
  const warnings: string[] = [];
  const dirty = new Set(vscode.workspace.textDocuments.filter((doc) => doc.isDirty).map((doc) => doc.uri.toString()));
  const relative = (path: string) => path.slice(WORKSPACE_ROOT.length + 1);
  const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

  for (const file of result.changed) {
    signal?.throwIfAborted();
    const uri = toWorkspaceUri(folder, file.path);
    if (!uri) continue;
    if (dirty.has(uri.toString())) {
      warnings.push(`${relative(file.path)}: not updated because the editor has unsaved changes.`);
      continue;
    }
    try {
      const parent = vscode.Uri.joinPath(uri, "..");
      if (parent.path !== folder.uri.path) await vscode.workspace.fs.createDirectory(parent);
      await vscode.workspace.fs.writeFile(uri, file.data);
    } catch (error) {
      warnings.push(`${relative(file.path)}: could not write (${describe(error)}).`);
    }
  }
  for (const path of result.deleted) {
    signal?.throwIfAborted();
    const uri = toWorkspaceUri(folder, path);
    if (!uri || dirty.has(uri.toString())) continue;
    try {
      await vscode.workspace.fs.delete(uri, { recursive: false, useTrash: false });
    } catch (error) {
      warnings.push(`${relative(path)}: could not delete (${describe(error)}).`);
    }
  }
  return warnings;
}

/** 警告を、プログラムの出力の後ろに付ける文面にする。 */
export function formatSyncNotes(skipped: string[], warnings: string[]): string {
  const lines: string[] = [];
  if (skipped.length) {
    const shown = skipped.slice(0, 5).map((path) => path.slice(WORKSPACE_ROOT.length + 1)).join(", ");
    lines.push(`likephp: ${skipped.length} file(s) were not made available to PHP because of the size limits (${shown}${skipped.length > 5 ? ", ..." : ""}).`);
  }
  for (const warning of warnings) lines.push(`likephp: ${warning}`);
  return lines.length ? lines.join("\n") + "\n" : "";
}
