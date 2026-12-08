import * as vscode from "vscode";
import { startCgiServer } from "./php-cgi";
import type { RuntimeManifest } from "./runtime";
import { extensionSettings, iniSettings, phpVersion, syncOptions } from "./settings";
import { sameBytes } from "./vfs";
import { collectWorkspace, toVirtualPath } from "./workspace-sync";

export function registerCgiPreview(
  context: vscode.ExtensionContext,
  load: (name: string) => Promise<Uint8Array>,
  manifest: () => Promise<RuntimeManifest>,
): void {
  const previews = new Map<string, { panel: vscode.WebviewPanel; show(path: string): Promise<void> }>();
  const output = vscode.window.createOutputChannel("Like-PHP Server");

  async function open(folder: vscode.WorkspaceFolder, file?: vscode.Uri): Promise<void> {
    const config = vscode.workspace.getConfiguration("likephp.server", folder.uri);
    const root = vscode.Uri.joinPath(folder.uri, config.get("docroot", "."));
    const docroot = toVirtualPath(folder, root);
    if (!docroot) throw new Error("The document root must be inside the workspace folder.");
    const filePath = file && toVirtualPath(folder, file);
    if (file && !filePath?.startsWith(docroot + "/")) throw new Error("The PHP file must be inside the document root.");
    const path = filePath ? filePath.slice(docroot.length).split("/").map(encodeURIComponent).join("/") : "/index.php";
    const key = folder.uri.toString();
    const existing = previews.get(key);
    if (existing) {
      existing.panel.reveal(vscode.ViewColumn.Beside);
      if (file) await existing.show(path);
      return;
    }

    const abort = new AbortController();
    const collect = () => collectWorkspace(folder, { ...syncOptions(folder.uri), signal: abort.signal });
    const panel = vscode.window.createWebviewPanel("likephp.preview", "Like-PHP: " + folder.name, vscode.ViewColumn.Beside, {
      localResourceRoots: [],
    });
    panel.webview.html = render("Like-PHP", "<p>Starting PHP?</p>");
    const startup = (async () => {
      if (!((await vscode.workspace.fs.stat(root)).type & vscode.FileType.Directory)) {
        throw new Error("The document root must be a directory.");
      }
      const [assets, snapshot] = await Promise.all([manifest(), collect()]);
      if (abort.signal.aborted) return;
      const server = await startCgiServer(load, assets, {
        docroot, router: config.get<string | null>("router", null), version: phpVersion(folder.uri),
        ini: iniSettings(folder.uri), extensions: extensionSettings(folder.uri), files: snapshot.files,
      }, (line) => output.appendLine(line));
      if (abort.signal.aborted) {
        server.dispose();
        return;
      }
      return { server, files: new Map(snapshot.files.map(({ path, data }) => [path, data])) };
    })();
    let currentPath = path;
    let revision = 0;
    let needsSync = false;
    async function show(nextPath: string): Promise<void> {
      currentPath = nextPath;
      const request = ++revision;
      const isCurrent = () => !abort.signal.aborted && request === revision;
      try {
        const running = await startup;
        if (!running || !isCurrent()) return;
        if (needsSync) {
          const snapshot = await collect();
          if (!isCurrent()) return;
          const files = new Map(snapshot.files.map(({ path, data }) => [path, data]));
          const changed = snapshot.files.filter(({ path, data }) => {
            const previous = running.files.get(path);
            return !previous || !sameBytes(previous, data);
          });
          running.server.sync(changed, [...running.files.keys()].filter((path) => !files.has(path)));
          running.files = files;
          needsSync = false;
        }
        const started = performance.now();
        const { response } = await running.server.request({ method: "GET", path: nextPath, headers: [], body: null });
        output.appendLine("GET " + nextPath + " " + response.status + " " + Math.round(performance.now() - started) + " ms");
        if (!isCurrent()) return;
        const mime = response.headers.find(([name]) => name.toLowerCase() === "content-type")?.[1] ?? "";
        const body = new TextDecoder().decode(response.body);
        const html = mime.split(";")[0].trim().toLowerCase() === "text/html" ? body : "<pre>" + escapeHtml(body) + "</pre>";
        panel.webview.html = render("HTTP " + response.status + " ? " + nextPath, html);
      } catch (error) {
        if (!isCurrent()) return;
        const message = error instanceof Error ? error.message : String(error);
        panel.webview.html = render("Like-PHP", "<pre>" + escapeHtml(message) + "</pre>");
        output.appendLine(message);
      }
    }
    previews.set(key, { panel, show });
    const save = vscode.workspace.onDidSaveTextDocument((document) => {
      if (!toVirtualPath(folder, document.uri)) return;
      needsSync = true;
      if (vscode.workspace.getConfiguration("likephp.server", folder.uri).get("autoReload", true)) void show(currentPath);
    });
    const close = panel.onDidDispose(() => {
      abort.abort();
      save.dispose();
      close.dispose();
      previews.delete(key);
      void startup.then((running) => running?.server.dispose(), () => undefined);
    });
    await show(path);
  }

  const command = (name: string, run: () => Promise<void>) => vscode.commands.registerCommand(name, async () => {
    try {
      await run();
    } catch (error) {
      void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
    }
  });
  context.subscriptions.push(
    { dispose() { for (const { panel } of previews.values()) panel.dispose(); output.dispose(); } },
    command("likephp.startServer", async () => {
      const folders = vscode.workspace.workspaceFolders ?? [];
      if (!folders.length) throw new Error("Open a workspace folder to start the PHP server.");
      const active = vscode.window.activeTextEditor?.document.uri;
      const folder = (active && vscode.workspace.getWorkspaceFolder(active))
        ?? (folders.length === 1 ? folders[0] : await vscode.window.showWorkspaceFolderPick());
      if (folder) await open(folder);
    }),
    command("likephp.stopServer", async () => {
      const running = [...previews.values()];
      if (!running.length) return;
      const active = vscode.window.activeTextEditor?.document.uri;
      const folder = active && vscode.workspace.getWorkspaceFolder(active);
      const selected = (folder && previews.get(folder.uri.toString()))
        ?? (running.length === 1 ? running[0] : await vscode.window.showQuickPick(
          running.map((preview) => ({ label: preview.panel.title, ...preview })),
          { placeHolder: "Select a PHP server to stop" },
        ));
      selected?.panel.dispose();
    }),
    command("likephp.previewActiveFile", async () => {
      const document = vscode.window.activeTextEditor?.document;
      const folder = document && vscode.workspace.getWorkspaceFolder(document.uri);
      if (!document || document.languageId !== "php" || !folder) throw new Error("Open a PHP file in the workspace.");
      await open(folder, document.uri);
    }),
  );
}

function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function render(label: string, body: string): string {
  const content = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">${body}`;
  return `<!doctype html><html><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; frame-src about:">
    <style>body { margin: 0; height: 100vh; display: flex; flex-direction: column; }
    header { padding: 8px 12px; } iframe { border: 0; flex: 1; background: white; }</style>
    </head><body><header>${escapeHtml(label)}</header>
    <iframe title="PHP response" sandbox srcdoc="${escapeHtml(content)}"></iframe></body></html>`;
}
