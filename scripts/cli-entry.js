#!/usr/bin/env node

/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Production bin entry wrapper.
 *
 * For most commands, global.gc() must be available for the memory-pressure
 * monitor's critical-tier cleanup. On POSIX under Node the entry exposes gc at
 * runtime and imports cli.js in this process; on Windows and under Bun it
 * launches the bundled CLI as a child with --expose-gc.
 *
 * For bootstrap fast paths: imports cli.js directly in-process, skipping the
 * spawnSync overhead. These paths do not need global.gc().
 *
 * 日本語
 * 本番用の bin エントリー（`qwen` コマンドの実体）となるラッパー。
 *
 * ほとんどのコマンドでは、メモリ圧迫モニター（memory-pressure monitor）の最重要段階
 * （critical-tier）のクリーンアップのために global.gc() が使える必要がある。
 * POSIX 上の Node では、このエントリーが実行時に gc を公開したうえで、同じプロセス内で
 * cli.js を import する。Windows と Bun では、バンドル済み CLI を --expose-gc 付きの
 * 子プロセスとして起動する。
 *
 * 起動を速くする高速パス（bootstrap fast path）では、cli.js をプロセス内で直接 import し、
 * spawnSync のオーバーヘッドを省く。これらのパスでは global.gc() は不要。
 *
 * 【補足】このファイルの役割（package.json の "bin": { "qwen": "scripts/cli-entry.js" }）:
 *  1. 引数の決定（更新後の再起動時は環境変数 QWEN_CODE_RELAUNCH_ARGS から復元）
 *  2. `--version` の即答（cli.js を読み込まずに済ませる最速パス）
 *  3. QWEN_HOME の事前解決と、自動更新で入った「管理 npm インストール」版の選択
 *  4. 子プロセス向けに自分自身のパスを QWEN_CODE_CLI として公開
 *  5. 実際の CLI 本体（dist/cli.js）を、同一プロセス内 import か子プロセス起動で実行
 *  6. 本体が終了コード 44（更新完了）で終わったら、新しい版で再起動
 * 関連: packages/cli/src/ui/standalone-update.ts（更新処理）、
 * packages/cli/src/config/compile-cache.ts（コンパイルキャッシュ）、
 * packages/desktop/scripts/prepare-runtime.js（デスクトップ版への同梱）。
 * import を `await import()` で遅延させているのは、--version 即答時に不要なモジュール読み込みを避けるため。
 */

// 【補足】自動更新後の再起動では、元の引数が JSON で環境変数に入って渡ってくる
// （relaunchAfterUpdate() 参照）。読み終えたら孫プロセスへ漏れないよう削除する。
const relaunchArgs = process.env['QWEN_CODE_RELAUNCH_ARGS'];
let cliArgs = process.argv.slice(2);
try {
  cliArgs = relaunchArgs ? JSON.parse(relaunchArgs) : cliArgs;
} catch {
  // Ignore stale or user-provided junk; normal argv is still usable.
  // （古い値やユーザーが入れたゴミ値は無視する。通常の argv はそのまま使える。）
}
delete process.env['QWEN_CODE_RELAUNCH_ARGS'];
delete process.env['QWEN_CODE_PENDING_COMPILE_CACHE'];

// 【補足】指定フラグが引数にあるか調べる。`--` 以降はサブコマンドへの引数なので見ない。
function hasFlag(flag, alias) {
  for (const arg of cliArgs) {
    if (arg === '--') {
      return false;
    }
    if (arg === flag || arg === alias) {
      return true;
    }
  }
  return false;
}

// 【補足】子プロセスを起動せず、このプロセス内で cli.js を読み込んでよいコマンドか判定する。
// serve（デーモン）/ mcp / memory / managed-runtime-bootstrap 系と、トップレベルの --help / --version が対象。
// これらは global.gc() を必要としない（=メモリ圧迫モニターを使わない）ため。
function isInProcessFastPath() {
  const first = cliArgs[0];
  if (
    first === 'serve' ||
    first === 'mcp' ||
    first === 'memory' ||
    first === 'managed-runtime-bootstrap' ||
    first === 'managed-runtime-bootstrap-worker'
  ) {
    return true;
  }
  if (first === undefined || first.startsWith('-')) {
    return hasFlag('--help', '-h') || hasFlag('--version', '-v');
  }
  return false;
}

// 【補足】`qwen --version` のようにサブコマンド無しで --version が付いたケース。
// CLI_VERSION 環境変数があれば何も読み込まずに即座に出力して終了する（最速パス）。
const isTopLevelVersion =
  (cliArgs[0] === undefined || cliArgs[0].startsWith('-')) &&
  hasFlag('--version', '-v');

if (isTopLevelVersion && process.env['CLI_VERSION']) {
  process.stdout.write(`${process.env['CLI_VERSION']}\n`);
  process.exit(0);
}

const { existsSync, readFileSync, realpathSync, statSync } = await import(
  'node:fs'
);
const { createHash } = await import('node:crypto');
const { homedir, tmpdir } = await import('node:os');
const { parseEnv } = await import('node:util');
const { fileURLToPath, pathToFileURL } = await import('node:url');
const { delimiter, dirname, join, parse, resolve, sep } = await import(
  'node:path'
);

const __dirname = dirname(fileURLToPath(import.meta.url));
const currentEntryPath = realpathSync(fileURLToPath(import.meta.url));

function getHomeDir() {
  try {
    return homedir() || tmpdir();
  } catch {
    return tmpdir();
  }
}

// 【補足】Qwen の設定ディレクトリ（既定 ~/.qwen）を決める。QWEN_HOME 環境変数があれば
// それを使い、"~" や "~/..." はホームディレクトリに展開する（シェルを経由しない場合に備える）。
function resolveQwenHome() {
  const configured = process.env['QWEN_HOME'];
  if (!configured) return join(getHomeDir(), '.qwen');
  if (configured === '~') return getHomeDir();
  if (configured.startsWith('~/') || configured.startsWith('~\\')) {
    return join(
      getHomeDir(),
      ...configured
        .slice(2)
        .split(/[/\\]+/)
        .filter(Boolean),
    );
  }
  return resolve(configured);
}

// 【補足】QWEN_HOME が環境変数に無い場合、~/.qwen/.env または ~/.env に書かれた値を先読みする。
// CLI 本体も .env を読むが、更新ディレクトリ（QWEN_HOME/updates/npm）を決める必要があるため
// 本体より前のここで解決しておく。"QWEN_HOME: value" という YAML 風の書き方も "=" に正規化して
// node:util の parseEnv（dotenv 形式のパーサ）に渡す。先頭の BOM（﻿）も除去する。
function preResolveQwenHome() {
  if (Object.hasOwn(process.env, 'QWEN_HOME')) return;
  const home = getHomeDir();
  for (const candidate of [join(home, '.qwen', '.env'), join(home, '.env')]) {
    try {
      const source = readFileSync(candidate, 'utf8')
        .replace(/^\uFEFF/, '')
        .replace(/^(\s*(?:export\s+)?QWEN_HOME):[^\S\r\n]+/gm, '$1=');
      const configured = parseEnv(source)['QWEN_HOME'];
      if (configured) {
        process.env['QWEN_HOME'] = configured;
        return;
      }
    } catch {
      // Match the CLI's quiet handling of missing or invalid home env files.
      // （ホームの env ファイルが無い・不正な場合の扱いは、CLI と同じく黙って無視する。）
    }
  }
}

// 【補足】この変数は下の getManagedNpmInstallation() が管理版を選んだときだけ "true" に設定し直す。
// 親プロセスから継承した値を信用しないよう、まず消しておく。
delete process.env['QWEN_CODE_MANAGED_NPM_UPDATE'];
preResolveQwenHome();

// 【補足】「管理 npm 版のピン（固定）」を環境変数から読む。
// 親の qwen が子の qwen を起動したとき、子が途中で入った新しい更新版ではなく親と同じ版を
// 使い続けるための仕組み（後述の長いコメント参照）。
// 次の条件をすべて満たすときだけ有効: bootstrap が自分自身のパスと一致、updateRoot が絶対パス、
// version が null（=管理版を使わない）か semver 形式の文字列。それ以外は undefined（ピン無し）。
function getManagedNpmPin() {
  try {
    const pin = JSON.parse(process.env['QWEN_CODE_MANAGED_NPM_PIN'] ?? '');
    if (pin.bootstrap !== currentEntryPath) return undefined;
    if (
      typeof pin.updateRoot !== 'string' ||
      resolve(pin.updateRoot) !== pin.updateRoot
    ) {
      return undefined;
    }
    if (pin.version === null) {
      return { version: null, updateRoot: pin.updateRoot };
    }
    return typeof pin.version === 'string' &&
      /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(
        pin.version,
      )
      ? { version: pin.version, updateRoot: pin.updateRoot }
      : undefined;
  } catch {
    return undefined;
  }
}

const managedNpmPin = getManagedNpmPin();
const managedNpmUpdateRoot =
  managedNpmPin?.updateRoot ?? join(resolveQwenHome(), 'updates', 'npm');

// 【補足】自動更新で QWEN_HOME/updates/npm/<エントリーパスのハッシュ>/versions/<版>/ に
// インストールされた「管理 npm 版」の CLI を探す。見つかれば { cliPath, packageJsonPath, version }。
// 1. ピンで version: null なら管理版は使わない
// 2. ピンが無ければ active.json（現在有効な版の記録）を読み、次をすべて確認する:
//    semver 形式か / 記録された bootstrap が自分と同じファイルか / ベース版（このパッケージ自体の版）が
//    記録時と同じか / このファイルの ctime が記録時と同じか（=再インストールされていないか）
// 3. 実際の package.json の name・version と cli.js の存在を確認
// どれかが合わなければ undefined を返し、同梱の cli.js を使う（壊れた更新で起動不能にならないため）。
function getManagedNpmInstallation() {
  try {
    if (managedNpmPin?.version === null) return undefined;
    const launcherRoot = join(
      managedNpmUpdateRoot,
      createHash('sha256').update(currentEntryPath).digest('hex').slice(0, 16),
    );
    let version = managedNpmPin?.version;
    if (version === undefined) {
      const active = JSON.parse(
        readFileSync(join(launcherRoot, 'active.json'), 'utf8'),
      );
      const basePackageJsonPath = [
        join(__dirname, 'package.json'),
        join(__dirname, '..', 'package.json'),
      ].find((candidate) => existsSync(candidate));
      if (!basePackageJsonPath) return undefined;
      const basePackage = JSON.parse(readFileSync(basePackageJsonPath, 'utf8'));
      if (
        typeof active.version !== 'string' ||
        !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(
          active.version,
        ) ||
        typeof active.bootstrap !== 'string' ||
        realpathSync(active.bootstrap) !== currentEntryPath ||
        active.baseVersion !== basePackage.version ||
        active.bootstrapCtimeMs !== statSync(currentEntryPath).ctimeMs
      ) {
        return undefined;
      }
      version = active.version;
    }
    const packageRoot = join(
      launcherRoot,
      'versions',
      version,
      'node_modules',
      '@qwen-code',
      'qwen-code',
    );
    const packageJsonPath = join(packageRoot, 'package.json');
    const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
    const cliPath = join(packageRoot, 'cli.js');
    if (
      pkg.name !== '@qwen-code/qwen-code' ||
      pkg.version !== version ||
      !existsSync(cliPath)
    ) {
      return undefined;
    }
    process.env['QWEN_CODE_MANAGED_NPM_UPDATE'] = 'true';
    return { cliPath, packageJsonPath, version };
  } catch {
    return undefined;
  }
}

// 【補足】↓ 以下の長いコメントの訳
// このビルドに到達するためにサブプロセスが呼ぶべきエントリー。
//
// `qwen …` をシェル経由で実行するスキルは、PATH 上で解決された `qwen` を使うが、それが
// 自分を起動したコードと同じとは限らない。実例: マシンに古いグローバルインストールがあったため、
// 最新ソースのデーモンが実行した `qwen review agent-prompt --role 0` が v0.19.10 のバイナリに届き、
// そのバージョンの `agent-prompt` は `--role` 導入前だったので "Missing required argument: chunk"
// で失敗した。このファイルは実行エントリーであり、自分自身のパスを知る唯一の存在なので、それを公開する。
// `getShellContextEnvVars` がこれを全シェルサブプロセスに渡し、呼び出し側は素の `qwen` より優先して使う。
//
// `||=` ではなく代入にしている理由: 継承された値は別セッションの CLI（外側の qwen がこの qwen を
// シェル経由で起動した場合）であり、それを尊重すると上と同じ版のずれが 1 段上で再発する。
// 各エントリーが自分自身を書き込むので、入れ子のセッションはそれぞれ自分のビルドを呼ぶ。
// 管理版のピンにより、バックグラウンド更新が有効版の指す先を変えても、入れ子の呼び出しは
// 実行中セッションのビルドに留まる。更新後の再起動ではそのピンを消し、ランチャーのラッパーが
// 新しく有効になったビルドを選ぶようにする。
//
// 例外が 1 つあるが、向きは同じ: スタンドアロンパッケージはこのファイルをシム（`bin/qwen`）経由で
// 起動する。シムは同梱の Node を選び（ホストに Node が無い場合もある）、QWEN_CODE_LAUNCHER_PATH で
// 自分の存在を知らせる。この場合「このビルドに到達するエントリー」はシムの方である。代わりにこの
// ファイルを書き込むと、`#!/usr/bin/env node` が何も解決しないマシンでそのスクリプトを
// サブプロセスに渡すことになってしまう。下の spawn パスが変数を消す前に読むこと。
// 単に読むだけでなく、ここで取得して即削除する: serve/mcp の高速パスは、以前この変数を
// 消していた spawn 分岐に到達しないため、ヒントがスタンドアロンデーモンの全子プロセスに漏れていた。
// すると別チェックアウトの子 qwen が外側のシムを読んで自分のエントリーとして再公開してしまう
// —— 間違ったビルドが、このビルドの印を付けて動くことになる。
// The entry a subprocess should call to reach THIS build.
//
// A skill that shells out to `qwen …` gets whatever `qwen` PATH resolves to, which
// is not necessarily the code that launched it: with an older global install on the
// machine, a current-source daemon's `qwen review agent-prompt --role 0` landed in a
// v0.19.10 binary whose `agent-prompt` predates `--role`, and the run died on
// "Missing required argument: chunk". This file is the executable entry and the one
// thing that knows its own path, so it publishes it; `getShellContextEnvVars` passes
// it to every shell subprocess, and a caller prefers it over a bare `qwen`.
//
// Assignment, not `||=`: an inherited value is another session's CLI — an outer
// qwen shelling out to this one — and honouring it re-creates the exact skew above,
// one level up. Each entry stamps itself, so nested sessions each call their own
// build. The managed-version pin keeps nested calls on the running session's build
// even if a background update changes the active pointer. A post-update relaunch
// clears that pin so the launcher's wrapper selects the newly active build.
//
// One exception, and it points the SAME way: the standalone package launches this
// file through a shim (`bin/qwen`) that selects the BUNDLED Node — the host may
// have none — and announces itself via QWEN_CODE_LAUNCHER_PATH. There, "the entry
// that reaches this build" is the shim: stamping this file instead would hand
// subprocesses a `#!/usr/bin/env node` script on a machine where that resolves to
// nothing. Read before the spawn path deletes the variable below.
// Captured AND deleted here, not just read: the serve/mcp fast path below never
// reaches the spawn branch that used to delete it, so the hint leaked into every
// child of a standalone daemon — and a child qwen from a DIFFERENT checkout
// would read the outer shim and republish it as its own entry: the wrong build,
// wearing this one's stamp.
const standaloneShim = process.env['QWEN_CODE_LAUNCHER_PATH'];
delete process.env['QWEN_CODE_LAUNCHER_PATH'];

// 【補足】managed-runtime-bootstrap 系はそれ自体がランタイム準備用のコマンドなので、
// 管理 npm 版への切り替えを行わない。
const managedRuntimeBootstrap =
  cliArgs[0] === 'managed-runtime-bootstrap' ||
  cliArgs[0] === 'managed-runtime-bootstrap-worker';
const managedNpmInstallation = managedRuntimeBootstrap
  ? undefined
  : getManagedNpmInstallation();
const validStandaloneShim =
  standaloneShim && existsSync(standaloneShim) ? standaloneShim : undefined;
// 【補足】QWEN_CODE_CLI = 子プロセスが呼ぶべき qwen のパス。
// 管理 npm 版の情報（PIN/ROOT）も子に引き継ぎ、入れ子の qwen が同じ版を使うようにする。
// スタンドアロン版（シム経由）では npm の管理版は関係ないので消す。
process.env['QWEN_CODE_CLI'] =
  validStandaloneShim ?? fileURLToPath(import.meta.url);
if (validStandaloneShim) {
  delete process.env['QWEN_CODE_MANAGED_NPM_PIN'];
  delete process.env['QWEN_CODE_MANAGED_NPM_ROOT'];
} else {
  process.env['QWEN_CODE_MANAGED_NPM_ROOT'] = managedNpmUpdateRoot;
  process.env['QWEN_CODE_MANAGED_NPM_PIN'] = JSON.stringify({
    bootstrap: currentEntryPath,
    version: managedNpmInstallation?.version ?? null,
    updateRoot: managedNpmUpdateRoot,
  });
}
// 【補足】実行する cli.js と、版を読む package.json の候補（優先順）。
// 管理 npm 版 → 同じディレクトリ（npm パッケージ配置時）→ ../dist（ソースチェックアウトでの実行時）。
const cliPathCandidates = [
  managedNpmInstallation?.cliPath,
  join(__dirname, 'cli.js'),
  join(__dirname, '..', 'dist', 'cli.js'),
].filter(Boolean);
const packageJsonPathCandidates = [
  managedNpmInstallation?.packageJsonPath,
  join(__dirname, 'package.json'),
  join(__dirname, '..', 'package.json'),
].filter(Boolean);
const cliPath =
  cliPathCandidates.find((candidate) => existsSync(candidate)) ??
  cliPathCandidates[0];
const packageJsonPath =
  packageJsonPathCandidates.find((candidate) => existsSync(candidate)) ??
  packageJsonPathCandidates[0];

// Keep this separate from CLI_VERSION: esbuild replaces CLI_VERSION with the
// build package version, while this value must survive nested wrapper calls.
// （CLI_VERSION とは分けておくこと: esbuild は CLI_VERSION をビルド時のパッケージ版に置き換えるが、
// この値は入れ子のラッパー呼び出しを経ても保たれなければならない。）
// 【補足】QWEN_CODE_STARTUP_VERSION =「このセッションを起動した時点の版」。
// 途中で更新が入っても、実行中のセッションが自分の版を正しく報告するために使う。
if (!process.env['QWEN_CODE_STARTUP_VERSION']?.trim()) {
  try {
    const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
    process.env['QWEN_CODE_STARTUP_VERSION'] = pkg.version || 'unknown';
  } catch {
    // The CLI has its own version fallback when package metadata is unavailable.
    // （パッケージのメタデータが読めない場合は、CLI 側に独自の版フォールバックがある。）
  }
}

// 【補足】CLI_VERSION が無い場合の --version は package.json を読んで答える。
if (isTopLevelVersion) {
  try {
    const { readFileSync } = await import('node:fs');
    const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
    process.stdout.write(`${pkg.version || 'unknown'}\n`);
    process.exit(0);
  } catch {
    // Fall through to cli.js, which has its own version fallback.
    // （cli.js にフォールスルーする。cli.js にも独自の版フォールバックがある。）
  }
}

// 【補足】高速パス: このプロセス内で cli.js を直接 import する。
// module.enableCompileCache() は Node 22 の V8 コンパイルキャッシュを有効化し、2 回目以降の起動を速くする。
// serve の場合はキャッシュの場所を QWEN_CODE_PENDING_COMPILE_CACHE で CLI 本体へ伝え、
// 本体側（packages/cli/src/config/compile-cache.ts）でツールの子プロセスにも引き継がせる。
// process.argv[1] を cli.js に書き換えるのは、本体が「自分が直接実行された」と認識できるようにするため。
if (isInProcessFastPath()) {
  const { default: module } = await import('node:module');
  const compileCache = module.enableCompileCache?.();
  if (
    cliArgs[0] === 'serve' &&
    !process.env['NODE_COMPILE_CACHE'] &&
    compileCache?.status === module.constants?.compileCacheStatus?.ENABLED &&
    compileCache?.directory
  ) {
    process.env['QWEN_CODE_PENDING_COMPILE_CACHE'] = compileCache.directory;
  }
  process.argv[1] = cliPath;
  await import(pathToFileURL(cliPath).href);
} else {
  // 【補足】通常パス。CLI 本体が「更新が完了した」ことを知らせるための終了コード。
  const { spawnSync } = await import('node:child_process');
  const UPDATE_COMPLETE_EXIT_CODE = 44;
  // A child that never started comes back from spawnSync as
  // { status: null, signal: null, error }; say why instead of exiting silently.
  // （起動すらできなかった子プロセスは、spawnSync から { status: null, signal: null, error } として
  // 返ってくる。黙って終了せず、理由を表示する。）
  const SPAWN_FAILURE_EXIT_CODE = 126;
  const exitOnSpawnError = (command, error) => {
    // Node's message already reads "<syscall> <path> <code>"; add only what it
    // does not say.
    // （Node のメッセージは既に "<syscall> <path> <code>" の形なので、そこに含まれない情報だけを足す。）
    const detail = [
      ...[error.code, error.syscall].filter(
        (part) => typeof part === 'string' && !error.message.includes(part),
      ),
      ...(error.errno === undefined ? [] : [`errno ${error.errno}`]),
    ].join(' ');
    process.stderr.write(
      `Failed to start ${command}: ${error.message}${detail ? ` (${detail})` : ''}\n`,
    );
    process.exit(SPAWN_FAILURE_EXIT_CODE);
  };
  // cmd.exe metacharacters. Mirrors UNSAFE_CMD_CHARS in
  // packages/cli/src/ui/standalone-update.ts — kept local because this
  // plain-ESM entry ships in the standalone package and cannot import the
  // TypeScript sources.
  // （cmd.exe のメタ文字。packages/cli/src/ui/standalone-update.ts の UNSAFE_CMD_CHARS と同じ内容。
  // この素の ESM エントリーはスタンドアロンパッケージに同梱され、TypeScript ソースを import
  // できないため、ここにローカルで複製している。）
  const UNSAFE_CMD_CHARS = /[&|<>^%!"`\n\r]/;
  const entryPath = resolve(process.argv[1]);
  delete process.env['QWEN_CODE_LAUNCHER_PID'];
  const launchEnv = { ...process.env };

  // 【補足】更新後に再起動するためのランチャー（qwen / qwen.cmd 等）を探す。
  // 1. スタンドアロンのシムがあればそれを使う
  // 2. 無ければ PATH 上の qwen 候補から「このエントリーと同じインストールに属するもの」を選ぶ。
  //    同一ファイル（シンボリックリンク解決後も含む）なら最高スコア、それ以外は
  //    候補とエントリーの共通の親ディレクトリが深いほど高スコア。ルートしか共通しない候補は除外。
  //    （別のインストールの qwen を誤って起動しないための工夫）
  const findLauncher = () => {
    const launcherNames =
      process.platform === 'win32'
        ? ['qwen.cmd', 'qwen.exe', 'qwen']
        : ['qwen'];
    const entryRootLength = parse(entryPath).root.length;
    const launcherFromEnv = standaloneShim;
    const launcherCandidates = process.env['PATH']
      ?.split(delimiter)
      .flatMap((dir) => launcherNames.map((name) => join(dir, name)))
      .filter((candidate) => existsSync(candidate));
    return launcherFromEnv && existsSync(launcherFromEnv)
      ? launcherFromEnv
      : launcherCandidates
          ?.map((candidate) => {
            if (resolve(candidate) === entryPath) {
              return { candidate, score: Number.MAX_SAFE_INTEGER };
            }
            try {
              if (realpathSync(candidate) === realpathSync(entryPath)) {
                return { candidate, score: Number.MAX_SAFE_INTEGER };
              }
            } catch {
              // Fall back to matching the installation prefix.
              // （インストール先のプレフィックス一致による判定にフォールバックする。）
            }
            let parent = resolve(dirname(candidate));
            while (
              parent.length > entryRootLength &&
              entryPath !== parent &&
              !entryPath.startsWith(`${parent}${sep}`)
            ) {
              const next = dirname(parent);
              if (next === parent) break;
              parent = next;
            }
            return { candidate, score: parent.length };
          })
          .filter(({ score }) => score > entryRootLength)
          .sort((a, b) => b.score - a.score)[0]?.candidate;
  };

  // 【補足】CLI 本体が終了コード 44 で終わった（=更新をインストールした）ときに呼ばれ、
  // 同じ引数で新しい版を起動し直す。ランチャーが見つからない・起動できない場合は
  // 「次回から新しい版が使われる」と表示して終わる（更新自体は完了しているため）。
  // QWEN_CODE_SKIP_UPDATE_CHECK_ONCE で、再起動直後に再び更新確認しないようにする。
  const relaunchAfterUpdate = () => {
    const launcher = findLauncher();
    if (!launcher) {
      process.stderr.write(
        'Update successful! The new version will be used on your next run.\n',
      );
      process.exit(0);
    }
    const relaunchEnv = {
      ...launchEnv,
      QWEN_CODE_RELAUNCH_ARGS: JSON.stringify(cliArgs),
      QWEN_CODE_SKIP_UPDATE_CHECK_ONCE: 'true',
    };
    // This is a new startup after the managed update; let the new package stamp
    // its own version instead of inheriting the old process's session version.
    // （これは管理更新後の新しい起動なので、古いプロセスのセッション版を引き継がず、
    // 新しいパッケージに自分の版を書き込ませる。）
    // 【補足】PIN も消すことで、新しく有効になった版が選ばれるようにする。
    delete relaunchEnv['QWEN_CODE_STARTUP_VERSION'];
    delete relaunchEnv['QWEN_CODE_MANAGED_NPM_PIN'];
    if (
      process.platform === 'win32' &&
      launcher.endsWith('.cmd') &&
      UNSAFE_CMD_CHARS.test(launcher)
    ) {
      // The cmd.exe relaunch below hands its command line over verbatim
      // (windowsVerbatimArguments), which drops Node's escaping safety net:
      // a launcher path with cmd metacharacters would be re-tokenized into
      // extra commands. The update itself already landed, so skip the
      // relaunch instead of spawning a malformed command line.
      // （下の cmd.exe による再起動は、コマンドラインをそのまま渡す（windowsVerbatimArguments）ため、
      // Node のエスケープという安全網が無くなる。cmd のメタ文字を含むランチャーパスは
      // 余計なコマンドとして再分割されてしまう。更新自体は既に完了しているので、
      // 不正なコマンドラインを起動するより再起動をスキップする。）
      process.stderr.write(
        'Update successful! The new version will be used on your next run.\n',
      );
      process.exit(0);
      // Unreachable in production; keeps tests with a mocked exit honest.
      // （本番では到達しない。exit をモックしたテストで正しく振る舞うための return。）
      return;
    }
    const relaunchResult =
      process.platform === 'win32' && launcher.endsWith('.cmd')
        ? spawnSync(
            process.env['ComSpec'] ?? 'cmd.exe',
            ['/d', '/s', '/c', `""${launcher}""`],
            // cmd.exe does not understand Node's MSVCRT argv escaping: it
            // rewrites every embedded quote of the ""…"" idiom as \", and
            // cmd /s rule 2 then strips the line down to a literal
            // \"\"path\"\" program name (#12687). Hand the line over
            // verbatim, as shellExecutionService already does for cmd.
            // （cmd.exe は Node の MSVCRT 流の argv エスケープを理解しない。""…"" という書き方に
            // 埋め込まれた引用符をすべて \" に書き換えてしまい、さらに cmd /s の規則 2 によって
            // 行全体が \"\"path\"\" という文字どおりのプログラム名に削られてしまう（#12687）。
            // そのため shellExecutionService が cmd に対して既にそうしているように、行をそのまま渡す。）
            {
              stdio: 'inherit',
              env: relaunchEnv,
              windowsVerbatimArguments: true,
            },
          )
        : spawnSync(launcher, [], {
            stdio: 'inherit',
            env: relaunchEnv,
          });
    if (relaunchResult.error) {
      process.stderr.write(
        'Update successful! The new version will be used on your next run.\n',
      );
      exitOnSpawnError(launcher, relaunchResult.error);
      // 【補足】子がシグナルで終了した場合は、自分にも同じシグナルを送って同じ終わり方をする
      // （親シェルから見た終了状態を子と一致させるため）。
    } else if (relaunchResult.signal) {
      process.kill(process.pid, relaunchResult.signal);
    } else {
      process.exit(relaunchResult.status ?? 1);
    }
  };

  // A fresh Node image (the spawned or relaunched CLI) reaches the cache only
  // through NODE_COMPILE_CACHE; enabling it here also resolves the default
  // directory and honours NODE_DISABLE_COMPILE_CACHE. Like the serve fast
  // path, the value then reaches tool subprocesses too.
  // （新しい Node イメージ（起動される／再起動される CLI）は NODE_COMPILE_CACHE 経由でしか
  // キャッシュに到達できない。ここで有効化すると既定ディレクトリの解決と
  // NODE_DISABLE_COMPILE_CACHE の尊重も行われる。serve の高速パスと同様、この値は
  // ツールのサブプロセスにも届く。）
  const { default: module } = await import('node:module');
  const compileCache = module.enableCompileCache?.();
  const compileCacheEnv =
    !process.env['NODE_COMPILE_CACHE'] &&
    compileCache?.status === module.constants?.compileCacheStatus?.ENABLED &&
    compileCache?.directory
      ? { NODE_COMPILE_CACHE: compileCache.directory }
      : {};

  // Bun cannot expose gc at runtime (no v8.setFlagsFromString), so it keeps
  // the child with --expose-gc in argv, as Windows does.
  // （Bun は実行時に gc を公開できない（v8.setFlagsFromString が無い）ため、Windows と同様に
  // argv に --expose-gc を付けた子プロセスを使い続ける。）
  if (process.platform !== 'win32' && !process.versions.bun) {
    // Running the CLI in this process instead of a child saves a Node boot and
    // the idle launcher's memory for the whole session. The memory-pressure
    // monitor's global.gc() comes from the runtime flag instead of argv.
    // （子プロセスではなくこのプロセスで CLI を実行すると、Node の起動 1 回分と、セッション中ずっと
    // 待機しているだけのランチャーのメモリを節約できる。メモリ圧迫モニターの global.gc() は
    // argv ではなく実行時フラグから得る。）
    // 【補足】手順: (1) V8 フラグ --expose-gc を実行時に設定 (2) 新しい VM コンテキストで gc 関数を取得し
    // globalThis.gc に設定 (3) 終了コード 44 なら exit イベントで再起動 (4) argv を cli.js 用に
    // 組み替えて import。プロセス内実行なので、更新完了は 'exit' イベントで検知するしかない。
    const [{ setFlagsFromString }, { runInNewContext }] = await Promise.all([
      import('node:v8'),
      import('node:vm'),
    ]);
    setFlagsFromString('--expose-gc');
    globalThis.gc ??= runInNewContext('gc');
    process.on('exit', (code) => {
      if (code === UPDATE_COMPLETE_EXIT_CODE) relaunchAfterUpdate();
    });
    Object.assign(process.env, compileCacheEnv);
    process.argv.splice(1, Infinity, cliPath, ...cliArgs);
    await import(pathToFileURL(cliPath).href);
  } else {
    // 【補足】Windows / Bun: --expose-gc 付きで Node を子プロセス起動し、終了を同期的に待つ。
    // QWEN_CODE_LAUNCHER_PID は、子（CLI 本体）が親ランチャーの PID を知るために渡す。
    const result = spawnSync(
      process.execPath,
      ['--expose-gc', cliPath, ...cliArgs],
      {
        stdio: 'inherit',
        env: {
          ...process.env,
          ...compileCacheEnv,
          QWEN_CODE_LAUNCHER_PID: String(process.pid),
        },
      },
    );
    if (result.error) {
      exitOnSpawnError(`${process.execPath} ${cliPath}`, result.error);
    } else if (result.signal) {
      process.kill(process.pid, result.signal);
    } else if (result.status !== UPDATE_COMPLETE_EXIT_CODE) {
      process.exit(result.status ?? 1);
    } else {
      relaunchAfterUpdate();
    }
  }
}
