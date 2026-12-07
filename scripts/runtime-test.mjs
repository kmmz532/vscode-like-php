// ブラウザ（Chromium）上で、dist/web のCLI WorkerをホストのCLI経路（src/web/php-cli.ts）ごと動かして確認する。
// VS Code本体は使わないので、vscode-test-webが使えない環境でもランタイムだけは確かめられる。
//   npm run test:runtime
//   CHROMIUM_PATH=/path/to/chrome npm run test:runtime
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright";

const root = process.cwd();
const candidates = [
  process.env.CHROMIUM_PATH,
  "/opt/pw-browsers/chromium",
  "/opt/pw-browsers/chromium-1243/chrome-linux64/chrome",
].filter(Boolean);
const executablePath = candidates.find((path) => existsSync(path));

const bundle = await build({
  entryPoints: ["src/web/php-cli.ts"],
  bundle: true,
  write: false,
  format: "iife",
  globalName: "LikePhp",
  platform: "browser",
});
const cgiBundle = await build({
  entryPoints: ["src/web/php-cgi.ts"],
  bundle: true,
  write: false,
  format: "iife",
  globalName: "LikePhpCgi",
  platform: "browser",
});
const hostScript = bundle.outputFiles[0].text + "\n" + cgiBundle.outputFiles[0].text;
const page = (await readFile(join(root, "scripts/runtime-test-page.html"), "utf8")).replace("/*HOST*/", () => hostScript);

const types = { ".js": "text/javascript", ".json": "application/json", ".wasm": "application/wasm", ".html": "text/html" };
function serve(isolated) {
  const server = createServer(async (request, response) => {
    const headers = isolated
      ? { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp", "Cross-Origin-Resource-Policy": "same-origin" }
      : {};
    // VS Code Web のページに近い、blob: への接続を許さないCSP（拡張ホストのWorkerは作成元のCSPを引き継ぐ）。
    headers["Content-Security-Policy"] = "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:; worker-src 'self' blob:; connect-src 'self'";
    const url = new URL(request.url, "http://localhost");
    if (url.pathname === "/") {
      response.writeHead(200, { ...headers, "Content-Type": "text/html" }).end(page);
      return;
    }
    const base = url.pathname.startsWith("/sample/") ? root : join(root, "dist/web");
    const file = normalize(join(base, url.pathname));
    try {
      if (!file.startsWith(base) || !(await stat(file)).isFile()) throw new Error("not found");
      response.writeHead(200, { ...headers, "Content-Type": types[extname(file)] ?? "application/octet-stream" }).end(await readFile(file));
    } catch {
      response.writeHead(404, headers).end("not found");
    }
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

const browser = await chromium.launch({ headless: true, executablePath });
let failed = 0;
try {
  for (const isolated of [true, false]) {
    const server = await serve(isolated);
    const context = await browser.newContext();
    const tab = await context.newPage();
    tab.on("pageerror", (error) => console.error("pageerror:", error.message));
    await tab.goto(`http://127.0.0.1:${server.address().port}/`);
    const results = await tab.evaluate((only) => window.runAll(only), process.env.LIKEPHP_ONLY);
    console.log(`\n== crossOriginIsolated=${isolated} (SharedArrayBuffer ${results.sab ? "available" : "unavailable"})`);
    for (const item of results.cases) {
      if (!item.ok) failed++;
      console.log(`${item.ok ? "PASS" : "FAIL"}  ${item.name}${item.ok ? ` (${item.ms} ms)` : `\n      ${item.error}`}`);
    }
    await context.close();
    server.close();
  }
} finally {
  await browser.close();
}
if (failed) {
  console.error(`\n${failed} case(s) failed.`);
  process.exit(1);
}
console.log("\nLIKE_PHP_RUNTIME_OK");
