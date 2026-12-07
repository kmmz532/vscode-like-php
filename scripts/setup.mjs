// npm install の prepare で実行する開発環境の準備。
// 取得していないサブモジュールを取得し、このリポジトリと各サブモジュールでフックとgitの設定を有効にし、
// サブモジュールの依存を取得する。gitの管理下にない場合（配布物の展開先など）は何もしない。
// post-checkout と post-merge のフックからも実行し、ブランチの外れたサブモジュールを main に戻す。
import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

// gitのフックから実行された場合、親リポジトリを指す環境変数が設定されている。
// サブモジュールに対するgitコマンドがそれを引き継がないよう、取り除いて実行する。
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_(DIR|INDEX_FILE|WORK_TREE|PREFIX)$/.test(name)));
const run = (command, cwd = ".") => execSync(command, { cwd, env, stdio: "inherit" });
const read = (command, cwd = ".") => execSync(command, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

try {
  read("git rev-parse --git-dir");
} catch {
  process.exit(0);
}

const repositories = ["."];
collectSubmodules(".");

for (const directory of repositories) {
  // core.hooksPath：サブモジュールの記録を自動でコミットに含める。
  // push.recurseSubmodules：pushするときに、未pushのサブモジュールのコミットを先にpushする。
  // submodule.recurse：pullやcheckoutで、サブモジュールも記録されたコミットに合わせる。
  if (existsSync(join(directory, ".githooks"))) run("git config core.hooksPath .githooks", directory);
  run("git config push.recurseSubmodules on-demand", directory);
  run("git config submodule.recurse true", directory);
  if (directory !== ".") usePushProtocolOf(".", directory);
  if (directory !== "." && existsSync(join(directory, "package-lock.json")) && !existsSync(join(directory, "node_modules"))) {
    run("npm ci --no-audit --no-fund", directory);
  }
}

/**
 * サブモジュールを入れ子まで辿り、repositories に加える。取得していないものだけを初期化する。
 * 取得済みのサブモジュールは、開発中に記録より先へ進めている場合があるため、記録されたコミットへ戻さない。
 */
function collectSubmodules(directory) {
  if (!existsSync(join(directory, ".gitmodules"))) return;
  for (const line of read("git submodule status", directory).split("\n")) {
    const path = /^[-+ U][0-9a-f]+ (\S+)/.exec(line.trim() ? line : "")?.[1];
    if (!path) continue;
    if (line.startsWith("-")) run(`git submodule update --init -- "${path}"`, directory);
    const child = join(directory, path);
    attachToMain(child);
    repositories.push(child);
    collectSubmodules(child);
  }
}

/**
 * サブモジュールはHTTPSのURLで登録されている。親をSSHで取得している場合は、
 * 子のpush先もSSHにして、親と同じ認証でpushできるようにする。取得はHTTPSのまま変えない。
 */
function usePushProtocolOf(parent, directory) {
  const url = (cwd) => {
    try {
      return read("git remote get-url origin", cwd).trim();
    } catch {
      return "";
    }
  };
  const child = /^https:\/\/github\.com\/(.+)$/.exec(url(directory));
  if (url(parent).startsWith("git@github.com:") && child) {
    run(`git config remote.origin.pushurl git@github.com:${child[1]}`, directory);
  }
}

/**
 * サブモジュールはブランチのない状態で取得されるため、そのままではコミットしてもpushできない。
 * 親のcheckoutやpullでも、子は記録されたコミットへブランチなしで切り替わる。
 * ローカルの main がない、または main が現在のコミットの祖先であれば、main を現在のコミットまで進めて切り替える。
 * main に現在のコミットに含まれないコミットがある場合は、それを失わないよう何もしない。
 */
function attachToMain(directory) {
  const git = (command) => {
    try {
      return read(`git ${command}`, directory).trim();
    } catch {
      return undefined;
    }
  };
  if (git("symbolic-ref -q HEAD") !== undefined) return;
  const head = git("rev-parse HEAD");
  if (!head) return;
  const local = git("rev-parse --verify -q refs/heads/main");
  if (local !== undefined && git(`merge-base --is-ancestor ${local} ${head}`) === undefined) return;
  run("git checkout -q -B main HEAD", directory);
  if (git("rev-parse --verify -q refs/remotes/origin/main") !== undefined) {
    run("git branch -q --set-upstream-to=origin/main main", directory);
  }
}
