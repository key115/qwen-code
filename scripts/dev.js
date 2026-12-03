#!/usr/bin/env node
/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Development entry point for Qwen Code CLI.
 *
 * Runs the CLI from TypeScript source with prebuilt workspace dependencies.
 * Changes to packages/core or packages/cli are reflected immediately.
 *
 * Usage: npm run dev -- [args]
 * Example: npm run dev -- help
 *
 * 日本語
 * Qwen Code CLI の開発用エントリーポイント。
 *
 * ビルド済みのワークスペース依存パッケージを使いつつ、CLI 本体は TypeScript ソースから直接実行する。
 * packages/core や packages/cli の変更は再ビルドなしで即座に反映される。
 *
 * 使い方: npm run dev -- [引数]
 * 例: npm run dev -- help
 *
 * 【補足】このファイルの役割: `npm run dev`（ルート package.json）の本体。scripts/daemon-dev.js も
 * デーモン起動にこのファイルを経由する。仕組みは次のとおり:
 *   1. 一時ディレクトリに Node.js のカスタムモジュールローダー（loader.mjs）を生成する。
 *      `@qwen-code/qwen-code-core` などの import を、通常の解決先（ビルド済み dist/*.js）ではなく
 *      ソースの .ts ファイルへ差し替える（Java でいえばクラスパスを書き換えるイメージ）。
 *   2. そのローダーを登録する register.mjs を生成し、NODE_OPTIONS の `--import` で読み込ませる。
 *   3. tsx（TypeScript をその場で変換して実行するツール）で packages/cli/index.ts を起動する。
 *   4. 子プロセス終了時に一時ディレクトリを掃除し、終了コード／シグナルを呼び出し元に伝える。
 */

import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  writeFileSync,
  mkdtempSync,
  rmSync,
  existsSync,
  symlinkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
} from 'node:fs';
import { tmpdir, platform } from 'node:os';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
const cliPackageDir = join(root, 'packages', 'cli');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8'));

// Ensure qc-helper bundled skill can find user docs in dev mode.
// In dev, import.meta.url resolves to the source tree, so the bundled skill
// directory is packages/core/src/skills/bundled/qc-helper/. We create a
// symlink from there to docs/users/ so the skill can read docs at runtime.
//
// 日本語
// 開発モードでも、同梱スキル qc-helper がユーザー向けドキュメントを見つけられるようにする。
// 開発時は import.meta.url がソースツリーを指すので、同梱スキルのディレクトリは
// packages/core/src/skills/bundled/qc-helper/ になる。そこから docs/users/ への
// シンボリックリンクを作り、スキルが実行時にドキュメントを読めるようにする。
// 【補足】リリースビルドではビルド工程がドキュメントをコピーするため、この処理は開発時専用。
const qcHelperDocsLink = join(
  root,
  'packages',
  'core',
  'src',
  'skills',
  'bundled',
  'qc-helper',
  'docs',
);
const userDocsTarget = join(root, 'docs', 'users');
if (existsSync(userDocsTarget) && !existsSync(qcHelperDocsLink)) {
  mkdirSync(dirname(qcHelperDocsLink), { recursive: true });
  try {
    symlinkSync(userDocsTarget, qcHelperDocsLink);
  } catch {
    // Symlink may fail on some systems; non-critical for dev
    // 日本語: 環境によってはシンボリックリンク作成が失敗する（Windows の権限など）。開発には致命的でないので無視する
  }
}

// Entry point for the CLI
// 日本語: CLI のエントリーポイント（TypeScript ソース）
const cliEntry = join(cliPackageDir, 'index.ts');

// Create a temporary loader file
// 日本語: 一時的なローダーファイルを作る（パスは実行ごとに異なる qwen-dev-XXXX ディレクトリ配下）
const tmpDir = mkdtempSync(join(tmpdir(), 'qwen-dev-'));
const loaderPath = join(tmpDir, 'loader.mjs');

const coreDir = join(root, 'packages', 'core');
const coreSpecifier = '@qwen-code/qwen-code-core';
const coreSourceUrl = pathToFileURL(join(coreDir, 'index.ts')).href;
const coreSrcUrl = pathToFileURL(join(coreDir, 'src') + '/').href;

const coreExports = JSON.parse(
  readFileSync(join(coreDir, 'package.json'), 'utf-8'),
).exports;

// 【補足】「import 指定子（specifier）→ ソース .ts の file:// URL」の対応表。
// core の package.json の exports（サブパスごとの公開エントリー）を読み、
// 例: exports["./omni"].import = "./dist/src/omni/index.js" なら
//     "@qwen-code/qwen-code-core/omni" → packages/core/src/omni/index.ts に対応付ける。
// 後続で acp-bridge や channels パッケージの対応も同じ表に追加し、ローダーに埋め込む。
const coreSubpathSourceUrls = {};
for (const [subpath, conditions] of Object.entries(coreExports ?? {})) {
  const distEntry = conditions?.import;
  // Skips the root (handled below) and the string-valued entries — `./dist/*`,
  // `./src/*`, `./package.json` — whose target is not one fixed source file.
  // 日本語: ルート（"."、下のローダーで別扱い）と、値が文字列のエントリー（`./dist/*`, `./src/*`,
  // `./package.json`）はスキップする。後者は対象が 1 つの固定ソースファイルに決まらないため。
  if (subpath === '.' || typeof distEntry !== 'string') continue;
  if (!distEntry.startsWith('./dist/')) continue;
  const sourcePath = join(
    coreDir,
    distEntry.slice('./dist/'.length).replace(/\.js$/, '.ts'),
  );
  if (existsSync(sourcePath)) {
    coreSubpathSourceUrls[`${coreSpecifier}/${subpath.slice(2)}`] =
      pathToFileURL(sourcePath).href;
  }
}

// Shared node_modules may resolve the bridge from another checkout. Keep the
// daemon and its ACP children on this checkout's protocol without a build.
//
// 日本語
// 共有 node_modules（複数ワークツリーで共用している場合など）では、acp-bridge が別の
// チェックアウトから解決されてしまうことがある。デーモンとその ACP 子プロセスが、ビルドなしでも
// このチェックアウトのプロトコル定義を使うよう、ソースへ差し替える。
// 【補足】ACP（Agent Client Protocol）は、IDE などのクライアントとエージェント間の通信プロトコル。
const bridgeDir = join(root, 'packages', 'acp-bridge');
// `?? {}` rather than a bare read: a manifest without an `exports` map means
// there is nothing to remap, and `Object.entries(undefined)` would throw at
// module load — taking the launcher down for every caller, not just this
// remapping.
// 日本語: 素のアクセスではなく `?? {}` にしている理由: `exports` マップのない manifest なら
// 差し替える対象が無いだけだが、`Object.entries(undefined)` はモジュール読み込み時に例外を投げ、
// この差し替え処理だけでなくランチャー全体を、すべての呼び出し元で落としてしまうため。
const bridgeExports =
  JSON.parse(readFileSync(join(bridgeDir, 'package.json'), 'utf-8')).exports ??
  {};
for (const [subpath, conditions] of Object.entries(bridgeExports)) {
  const entry = conditions?.import;
  if (typeof entry !== 'string' || !entry.startsWith('./dist/')) continue;
  const sourcePath = join(
    bridgeDir,
    'src',
    entry.slice('./dist/'.length).replace(/\.js$/, '.ts'),
  );
  if (!existsSync(sourcePath)) continue;
  const specifier =
    subpath === '.'
      ? '@qwen-code/acp-bridge'
      : `@qwen-code/acp-bridge/${subpath.slice(2)}`;
  coreSubpathSourceUrls[specifier] = pathToFileURL(sourcePath).href;
}

// Keep shared worktree installs from mixing another checkout's channel build.
// 日本語: 共有ワークツリーのインストールで、別チェックアウトのチャネル（channels/*）ビルドが混ざらないようにする。
// 【補足】packages/channels/<name>/src/index.ts を、そのパッケージ名（package.json の name）で解決させる。
for (const name of readdirSync(join(root, 'packages', 'channels'))) {
  const directory = join(root, 'packages', 'channels', name);
  const manifest = join(directory, 'package.json');
  const entry = join(directory, 'src', 'index.ts');
  if (!existsSync(manifest) || !existsSync(entry)) continue;
  const channel = JSON.parse(readFileSync(manifest, 'utf8'));
  coreSubpathSourceUrls[channel.name] = pathToFileURL(entry).href;
}

coreSubpathSourceUrls['@qwen-code/channel-base/markdown-chunks'] =
  pathToFileURL(
    join(root, 'packages/channels/base/src/markdown-chunks.ts'),
  ).href;

// 【補足】生成するローダーのソースコード（文字列）。Node.js の module customization hooks の
// resolve フックを export する。import のたびに Node から呼ばれ、
//   1. core のルート指定子、または対応表にある指定子なら、ソースの .ts URL を返す
//      （shortCircuit: true = 以降の解決処理を打ち切る）
//   2. `@qwen-code/qwen-code-core/<深いパス>` なら packages/core/src/<パス>.ts / .tsx を探す
//   3. それ以外は nextResolve（Node 標準の解決）に任せる
// この文字列の中身は実行されるコードなので、ここにはコメントを足さないこと。
const loaderCode = `
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const coreSourceUrl = '${coreSourceUrl}';
const coreSubpathSourceUrls = ${JSON.stringify(coreSubpathSourceUrls, null, 2)};
const coreSrcUrl = '${coreSrcUrl}';
const corePrefix = '${coreSpecifier}/';

export function resolve(specifier, context, nextResolve) {
  const url =
    specifier === '${coreSpecifier}'
      ? coreSourceUrl
      : coreSubpathSourceUrls[specifier];
  if (url) {
    return {
      shortCircuit: true,
      url,
      format: 'module',
    };
  }
  if (specifier.startsWith(corePrefix)) {
    // Deep paths mirror packages/core/src; leave missing files to Node.
    const sub = specifier.slice(corePrefix.length).replace(/\\.js$/, '');
    for (const ext of ['.ts', '.tsx']) {
      const candidate = new URL(sub + ext, coreSrcUrl);
      if (existsSync(fileURLToPath(candidate))) {
        return { shortCircuit: true, url: candidate.href, format: 'module' };
      }
    }
  }
  return nextResolve(specifier, context);
}
`;

writeFileSync(loaderPath, loaderCode);

// Create the register script that uses the new register() API
// 日本語: 新しい register() API（node:module）を使う登録スクリプトを作る。
// 【補足】`--import register.mjs` で起動時に先に読み込まれ、上のローダーをフックとして登録する。
const registerPath = join(tmpDir, 'register.mjs');
const loaderUrl = pathToFileURL(loaderPath).href;
const registerCode = `
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';

register('${loaderUrl}', pathToFileURL('./'));
`;
writeFileSync(registerPath, registerCode);

// Preserve existing NODE_OPTIONS (e.g. VS Code debugger injects --inspect flags via NODE_OPTIONS)
// 日本語: 既存の NODE_OPTIONS は残す（例: VS Code のデバッガーは NODE_OPTIONS 経由で --inspect を注入する）
const existingNodeOptions = process.env.NODE_OPTIONS || '';
const importFlag = `--import ${pathToFileURL(registerPath).href}`;

const env = {
  ...process.env,
  DEV: 'true',
  // Report the real package version (like scripts/start.js) so the UI shows
  // e.g. "v0.19.4" instead of "dev". DEV=true / NODE_ENV=development remain the
  // signals that distinguish a dev build.
  // 日本語: 実際のパッケージバージョンを報告する（scripts/start.js と同様）。UI に "dev" ではなく
  // 例えば "v0.19.4" と表示させるため。開発ビルドかどうかの判別は DEV=true / NODE_ENV=development で行う。
  CLI_VERSION: pkg.version,
  NODE_ENV: 'development',
  NODE_OPTIONS: `${existingNodeOptions} --expose-gc ${importFlag}`.trim(),
  // The entry a `qwen …` subprocess should call to reach THIS build — without
  // it, a skill that shells out to `qwen` gets whatever PATH resolves, which on
  // a dev machine is routinely an older global install. Assignment, not `??` or
  // `||=`: an inherited value is another session's CLI (a dev CLI started from
  // inside an outer qwen session's shell — the usual dogfooding flow), and
  // honouring it re-points every subprocess at the outer build — the same skew,
  // one level up, and silent. Each entry stamps itself; nested sessions each
  // call their own build. This one line also covers `npm run dev:daemon`, which
  // launches serve through this file.
  //
  // 日本語
  // `qwen …` を呼ぶサブプロセスが「このビルド」に到達するためのエントリー。これがないと、
  // `qwen` をシェル経由で実行するスキルは PATH で見つかったものを使うことになり、開発マシンでは
  // たいてい古いグローバルインストール版になってしまう。`??` や `||=` ではなく単純代入にしている
  // 理由: 継承された値は別セッションの CLI である（外側の qwen セッションのシェル内から開発版 CLI を
  // 起動する、いわゆるドッグフーディングでよくある流れ）。それを尊重するとすべてのサブプロセスが
  // 外側のビルドを指してしまう。同じズレが 1 階層上で、しかも気付かれずに起きる。各エントリーが
  // 自分自身を書き込むので、入れ子のセッションはそれぞれ自分のビルドを呼ぶ。この 1 行で、
  // このファイル経由で serve を起動する `npm run dev:daemon` もカバーされる。
  // 【補足】--expose-gc は global.gc() を使えるようにする Node のフラグ（メモリ計測などで使用）。
  QWEN_CODE_CLI: fileURLToPath(import.meta.url),
};

// On Windows, use tsx.cmd; on Unix, use tsx directly
// 日本語: Windows では tsx.cmd、Unix では tsx を直接使う
// 【補足】実際の優先順位: (1) ローカルの node_modules/tsx/dist/cli.mjs があれば現在の node 実行ファイル
// （process.execPath）で直接起動（シェル不要）→ (2) node_modules/.bin の tsx → (3) PATH 上の tsx。
const isWin = platform() === 'win32';
const tsxBinName = isWin ? 'tsx.cmd' : 'tsx';
const localTsxCli = join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const localTsxCmd = join(root, 'node_modules', '.bin', tsxBinName);
const hasLocalTsxCli = existsSync(localTsxCli);
const tsxCmd = hasLocalTsxCli
  ? process.execPath
  : existsSync(localTsxCmd)
    ? localTsxCmd
    : tsxBinName;
const tsxArgs = [
  ...(hasLocalTsxCli ? [localTsxCli] : []),
  '--tsconfig',
  join(cliPackageDir, 'tsconfig.json'),
  cliEntry,
  ...process.argv.slice(2),
];
const useShell = isWin && !hasLocalTsxCli;

const child = spawn(tsxCmd, tsxArgs, {
  stdio: 'inherit',
  env,
  cwd: process.cwd(),
  shell: useShell, // Needed only when falling back to tsx.cmd on Windows. （Windows で tsx.cmd にフォールバックする場合にのみ必要）
});

child.on('error', (err) => {
  console.error('Failed to start dev server:', err.message);
  try {
    rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors
    // 日本語: 後始末のエラーは無視する
  }
  process.exit(1);
});

child.on('close', (code, signal) => {
  // Cleanup temp directory
  // 日本語: 一時ディレクトリを削除する
  try {
    rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors
    // 日本語: 後始末のエラーは無視する
  }
  // A signal-killed child reports `code === null`, and `code ?? 0` read that as
  // success. This launcher is a QWEN_CODE_CLI entry now: a review gate command
  // OOM-killed mid-run must not come back green. Re-raise the signal the way
  // cli-entry.js does, so the caller sees the same death; fall back to a
  // non-zero exit if the signal cannot be re-raised.
  //
  // 日本語
  // シグナルで殺された子プロセスは `code === null` を報告し、以前の `code ?? 0` はそれを成功と
  // 解釈していた。このランチャーは現在 QWEN_CODE_CLI のエントリーでもあるので、レビューゲートの
  // コマンドが実行途中で OOM（メモリ不足）により kill されたのに成功扱いで戻ってきてはならない。
  // cli-entry.js と同じように、同じシグナルを自分自身に送り直して呼び出し元に同じ死に方を見せる。
  // シグナルを送り直せない場合は 0 以外の終了コードで終わる。
  if (signal) {
    try {
      process.kill(process.pid, signal);
      return;
    } catch {
      process.exit(1);
    }
  }
  process.exit(code ?? 1);
});
