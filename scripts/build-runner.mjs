// php-cli-wasm のWorkerをバンドルし、PHPのWASMと拡張の共有ライブラリを dist/web/ に配置する。
//   LIKEPHP_VERSIONS=8.3,8.4,8.5  同梱するPHPの版（既定は 8.3,8.4,8.5）。
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const output = "dist/web";
const versions = (process.env.LIKEPHP_VERSIONS ?? "8.3,8.4,8.5").split(",").map((version) => version.trim()).filter(Boolean);
const catalog = JSON.parse(await readFile("src/web/extensions.json", "utf8"));

await build({
  entryPoints: { "php-cli": "src/web/php-cli-worker.ts" },
  bundle: true,
  outdir: output,
  platform: "browser",
  format: "iife",
  external: ["node:*"],
  // php-wasmのグルーコードは import.meta.url からWASMの場所を作る。WASMは wasmBinary で渡すので、使わない固定値にする。
  define: { "import.meta.url": '"https://likephp-assets.invalid/"' },
});

// CGI Worker は版ごとに別のバンドルにする（グルーコードがWASMのハッシュ名を持つため）。
for (const version of versions) {
  const cgiGlue = join(dirname(require.resolve("php-cgi-wasm/package.json")), `php${version}-cgi-worker.mjs`);
  await build({
    entryPoints: { [`php-cgi-${version}`]: "src/web/php-cgi-worker.ts" },
    bundle: true,
    outdir: output,
    platform: "browser",
    format: "iife",
    external: ["node:*"],
    alias: { "php-cgi-glue": cgiGlue },
    define: { "import.meta.url": '"https://likephp-assets.invalid/"' },
  });
}

const packageDirectory = (name) => dirname(require.resolve(`${name}/package.json`));
const copyAsset = async (from, to) => {
  await mkdir(dirname(join(output, to)), { recursive: true });
  await copyFile(from, join(output, to));
};

const manifest = { versions, extensions: {} };
for (const version of versions) {
  // CLIのWASMの名前は、グルーコードが参照している内容のハッシュ。
  const glue = await readFile(join(packageDirectory("php-cli-wasm"), `php${version}-cli-web.mjs`), "utf8");
  const wasm = /"([0-9a-f]{40}\.wasm)"/.exec(glue)?.[1];
  if (!wasm) throw new Error(`Could not find the php-cli-wasm binary for PHP ${version}.`);
  await copyAsset(join(packageDirectory("php-cli-wasm"), wasm), `php-${version}-cli.wasm`);

  const cgiGlueSource = await readFile(join(packageDirectory("php-cgi-wasm"), `php${version}-cgi-worker.mjs`), "utf8");
  const cgiWasm = /"([0-9a-f]{40}\.wasm)"/.exec(cgiGlueSource)?.[1];
  if (!cgiWasm) throw new Error(`Could not find the php-cgi-wasm binary for PHP ${version}.`);
  await copyAsset(join(packageDirectory("php-cgi-wasm"), cgiWasm), `php-${version}-cgi.wasm`);

  manifest.extensions[version] = {};
  for (const [extension, packages] of Object.entries(catalog)) {
    const libs = [];
    for (const name of packages) {
      const directory = packageDirectory(name);
      const module = await import(pathToFileURL(join(directory, "index.mjs")).href);
      for (const lib of module.getLibs({ phpVersion: version })) {
        if (libs.some((existing) => existing.name === lib.name)) continue;
        const source = new URL(lib.url);
        const file = `ext/${version}/${lib.name}`;
        await copyAsset(source, file);
        libs.push({ name: lib.name, file, ini: Boolean(lib.ini) });
      }
    }
    manifest.extensions[version][extension] = libs;
  }
}
await writeFile(join(output, "extensions.json"), JSON.stringify(manifest, null, 2) + "\n");
