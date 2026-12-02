/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shell AST Parser — powered by web-tree-sitter + tree-sitter-bash.
 *
 * Provides:
 *   1. `initParser()`           – lazy singleton Parser initialisation
 *   2. `parseShellCommand()`    – parse a command string into a tree-sitter Tree
 *   3. `isShellCommandReadOnlyAST()` – AST-based read-only command detection
 *   4. `extractCommandRules()`  – extract minimum-scope wildcard permission rules
 *
 * 日本語
 * シェル AST パーサー — web-tree-sitter + tree-sitter-bash で実装。
 *
 * 提供する機能:
 *   1. `initParser()`           – パーサーの遅延初期化（lazy）シングルトン
 *   2. `parseShellCommand()`    – コマンド文字列を tree-sitter の構文木（Tree）にパースする
 *   3. `isShellCommandReadOnlyAST()` – AST ベースで「読み取り専用コマンドか」を判定する
 *   4. `extractCommandRules()`  – 最小スコープのワイルドカード権限ルールを抽出する
 */

// 【補足】このファイルの役割:
// シェルコマンド文字列を tree-sitter-bash（WASM 版）で構文解析し、次の 2 つの判断材料を作る。
//   (a) 安全性分類: 'read-only' / 'write' / 'unknown' の 3 値（classifyShellCommandSafety 等）。
//       'unknown' は「安全と断定できない」の意味で、呼び出し側は確認ダイアログを出す側に倒す。
//   (b) 権限ルール抽出: 「常に許可」用の `git clone *` のような最小スコープのルール文字列。
// 主な呼び出し元:
//   - packages/core/src/permissions/permission-manager.ts（isShellCommandReadOnlyAST* で自動許可判定）
//   - packages/core/src/tools/shell.ts（読み取り専用判定と extractCommandRules による許可ルール生成）
//   - packages/core/src/core/plan-mode-shell-policy.ts / followup/speculationToolGate.ts（classifyShellCommandSafety*）
//   - packages/core/src/services/cron-gate.ts / tools/cron-create.ts（extractCommandRules）
// 関連ファイル: shell-safety-rules.ts（sed/awk の詳細判定）、shellReadOnlyChecker.ts（WASM が
// 使えない時の正規表現ベースのフォールバック）、git-config-safety.ts（ローカル git 設定の危険検出）。
// 設計方針: 判断に迷うものは必ず 'unknown'（安全側）に倒す。誤って read-only と判定すると、
// ユーザー確認なしに書き込み系コマンドが実行されてしまうため。

// 【補足】`import type` は型情報だけを取り込む ESM 構文で、コンパイル後の JS には残らない
// （Java の import とは異なり実行時の依存を作らない）。実体は initParser() 内で動的 import する。
import type Parser from 'web-tree-sitter';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getLocalGitConfigRisk } from './git-config-safety.js';
import { isShellCommandReadOnly } from './shellReadOnlyChecker.js';
import {
  classifyAwkCommandSafety,
  classifySedCommandSafety,
  hasShellPatternExpansion,
} from './shell-safety-rules.js';

// 【補足】文字列リテラルのユニオン型（union type）。Java の enum に近いが、実体は単なる文字列で、
// この 3 つ以外の値をコンパイル時に弾く。'unknown' は「判定不能＝安全とは言えない」を表す。
export type ShellCommandSafety = 'read-only' | 'write' | 'unknown';
type Safety = ShellCommandSafety;
// ---------------------------------------------------------------------------
// Constants
// （定数の定義）
// ---------------------------------------------------------------------------

/**
 * Load a WASM file as a Uint8Array.
 *
 * In bundle mode (esbuild with wasmBinaryPlugin), the `?binary` import is
 * transformed at build-time to embed the WASM bytes inline, so `dynamicImport`
 * succeeds and returns the bytes immediately — no external vendor files needed.
 *
 * In source / transpiled mode (Vitest, tsx, etc.), the `?binary` specifier is
 * unknown to Node's module resolver and the import throws.  The catch block
 * falls back to reading the file directly from node_modules.
 *
 * 日本語
 * WASM ファイルを Uint8Array として読み込む。
 *
 * バンドルモード（wasmBinaryPlugin を使った esbuild ビルド）では、`?binary` 付きの import が
 * ビルド時に変換されて WASM のバイト列がインライン埋め込みされるため、`dynamicImport` は成功し
 * すぐにバイト列を返す — 外部のベンダーファイルは不要。
 *
 * ソース／トランスパイル実行モード（Vitest、tsx など）では、`?binary` 指定子は Node の
 * モジュール解決が知らないため import が例外を投げる。catch ブロックで node_modules から
 * 直接ファイルを読む方法にフォールバックする。
 *
 * 【補足】isBundleMode は「このモジュール自身のファイルパスに src/ や dist/src/ を含まない」
 * ことで判定している（単一ファイルにバンドルされた dist/cli.js から実行されている状況）。
 * `process.getBuiltinModule?.('fs')` はオプショナルチェーン付き呼び出しで、Node のバージョンに
 * よって関数が無い場合は undefined になり、`??` で静的 import した fs にフォールバックする。
 */
async function loadWasmBinary(
  dynamicImport: () => Promise<unknown>,
  fallbackSpecifier: string,
): Promise<Uint8Array> {
  const nativeFs =
    (process.getBuiltinModule?.('fs') as
      | typeof import('node:fs')
      | undefined) ?? fs;
  const moduleFilePath = fileURLToPath(import.meta.url);
  const isBundleMode =
    !moduleFilePath.includes(path.join('src', '')) &&
    !moduleFilePath.includes(path.join('dist', 'src', ''));

  try {
    if (isBundleMode) {
      // Bundle mode: esbuild replaces `?binary` imports with inline Uint8Array.
      // バンドルモード: esbuild が `?binary` import をインラインの Uint8Array に置き換えている。
      const mod = await dynamicImport();
      const wasmBinary = (mod as { default?: unknown }).default;
      if (wasmBinary instanceof Uint8Array && wasmBinary.byteLength > 0) {
        return wasmBinary;
      }
    }
  } catch {
    // Fall through to node_modules lookup below.
    // 下の node_modules 探索に処理を流す。
  }

  // Source / dev mode: read the file directly from node_modules.
  // ソース／開発モード: node_modules からファイルを直接読む。
  // 【補足】ESM には CommonJS の require が無いため createRequire で作り、require.resolve で
  // パッケージ内ファイルの絶対パスを解決している。
  const require = createRequire(import.meta.url);
  const filePath = require.resolve(fallbackSpecifier);
  return new Uint8Array(nativeFs.readFileSync(filePath));
}

/**
 * Root commands considered read-only by default (no sub-command analysis needed
 * unless explicitly listed in COMMANDS_WITH_SUBCOMMANDS).
 *
 * 日本語
 * デフォルトで読み取り専用とみなすルートコマンド（COMMANDS_WITH_SUBCOMMANDS に明示的に
 * 載っていない限り、サブコマンド解析は不要）。
 *
 * 【注意: 実装との差異】COMMANDS_WITH_SUBCOMMANDS という定数はこのファイルに存在しない。
 * 実際には git/find/sed/awk/sort/tree/uniq/printf/rg/less/more などは evaluateCommandSafety()
 * 内の個別分岐で引数まで検査され、ここに載っていても無条件に read-only にはならない。
 */
const READ_ONLY_ROOT_COMMANDS = new Set([
  'awk',
  'basename',
  'cat',
  'cd',
  'column',
  'cut',
  'df',
  'dirname',
  'du',
  'echo',
  'find',
  'git',
  'grep',
  'head',
  'less',
  'ls',
  'more',
  'printenv',
  'printf',
  'ps',
  'pwd',
  'rg',
  'ripgrep',
  'sed',
  'sort',
  'stat',
  'tail',
  'tree',
  'uniq',
  'wc',
  'which',
  'where',
  'whoami',
]);

// 【補足】ファイルシステムを変更することが明らかなルートコマンド。これに一致すると（--help 等を
// 除き）'write' と判定される。find -exec の中で呼ばれるコマンドの判定にも使う。
const WRITE_ROOT_COMMAND =
  /^(chgrp|chmod|chown|cp|install|ln|mkdir|mkfifo|mknod|mv|rename|rm|rmdir|shred|touch|truncate|unlink)$/;
/** Git sub-commands considered read-only. （読み取り専用とみなす git サブコマンド。） */
const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  'blame',
  'branch',
  'cat-file',
  'diff',
  'grep',
  'log',
  'ls-files',
  'remote',
  'rev-parse',
  'show',
  'status',
  'describe',
]);
// 【補足】リポジトリや作業ツリーを変更する git サブコマンド。
const WRITE_GIT_SUBCOMMAND =
  /^(add|am|checkout|cherry-pick|clean|clone|commit|fetch|gc|init|merge|mv|pull|push|rebase|reset|restore|revert|rm|stash|switch)$/;
/** git remote actions that mutate state. （状態を変更する git remote のアクション。） */
const WRITE_GIT_REMOTE_ACTION =
  /^(add|remove|rm|rename|set-branches|set-head|set-url|update)$/;
// 【補足】外部ヘルパー（外部 diff ツール、textconv フィルタ、GPG 署名検証、ページャ等）を起動しうる
// git オプション。これらは設定次第で任意プログラムを実行するため、read-only とは断定しない。
const GIT_EXTERNAL_HELPER_OPTION =
  /^--(?:ext-diff|filters|show-signature|textconv|open-files-in-pager)(?:=|$)/;
// 【補足】git commit の「値を取る」オプション（-m <msg> など）。値部分（例: メッセージ中の
// "--help"）をフラグと誤認しないよう、withoutOptionValues() で値を読み飛ばすのに使う。
const GIT_COMMIT_VALUE_OPTION =
  /^(?:-[CcFmt]|--(?:author|cleanup|date|file|fixup|message|pathspec-from-file|reedit-message|reuse-message|squash|template|trailer))$/;
/** git branch flags that mutate state. （状態を変更する git branch のフラグ。） */
const WRITE_GIT_BRANCH_FLAG =
  /^(?:-[cCdDmMu](?:.|$)|--(?:delete|move|copy|set-upstream(?:-to)?|unset-upstream|create-reflog|edit-description)(?:=|$))/;
// 【補足】git branch を「一覧表示モード」にするフラグ。これがあればブランチ名引数があっても
// 作成ではなくフィルタとして扱われる。
const GIT_BRANCH_LIST_FLAG =
  /^(?:-[alr]|--(?:all|list|remotes|show-current|contains|no-contains|merged|no-merged|points-at))(?:=|$)/;

// 【補足】find の出力先ファイルへ書き込む述語（-fls / -fprint / -fprintf）。
const BLOCKED_FIND_PREFIXES = ['-fls', '-fprint', '-fprintf'];
// 【補足】次の引数を値として取る find の述語。値を読み飛ばして誤判定（値を述語と誤認）を防ぐ。
const FIND_VALUE_PREDICATE =
  /^-(?:[ac]?newer|newer[a-z]{2}|[acm](?:min|time)|context|fstype|gid|group|i?(?:lname|name|path|regex)|inum|links|maxdepth|mindepth|path|perm|printf|regextype|samefile|size|type|uid|used|user|wholename|xtype)$/;

// 【補足】値を取る uniq のオプション。uniq は 2 つ目の位置引数が出力ファイルになるため、
// 位置引数を正しく数えるのに使う（evaluateUniqSafety）。
const UNIQ_VALUE_OPTIONS = new Set(
  '-f --skip-fields -s --skip-chars -w --check-chars'.split(' '),
);
/**
 * Write-redirection operators in file_redirect nodes.
 * Input-only redirections (`<`, `<<`, `<<<`) are safe.
 *
 * 日本語
 * file_redirect ノード内の書き込みリダイレクト演算子。
 * 入力専用のリダイレクト（`<`, `<<`, `<<<`）は安全。
 */
const WRITE_REDIRECT_OPERATORS = new Set(['>', '>>', '&>', '&>>', '>|']);

/**
 * Map of root command → known sub-command sets.
 * Used by `extractCommandRules()` to identify sub-commands vs arguments.
 *
 * 日本語
 * ルートコマンド → 既知サブコマンド集合 のマップ。
 * `extractCommandRules()` が「サブコマンド」と「引数」を見分けるのに使う。
 *
 * 【補足】`Record<string, Set<string>>` は Java の `Map<String, Set<String>>` 相当の
 * オブジェクト型。ここに無いルートコマンドは、最初の引数がサブコマンドとはみなされず
 * `<root> *` というルールになる。
 */
const KNOWN_SUBCOMMANDS: Record<string, Set<string>> = {
  git: new Set([
    'add',
    'am',
    'archive',
    'bisect',
    'blame',
    'branch',
    'bundle',
    'cat-file',
    'checkout',
    'cherry-pick',
    'clean',
    'clone',
    'commit',
    'config',
    'describe',
    'diff',
    'fetch',
    'format-patch',
    'gc',
    'grep',
    'init',
    'log',
    'ls-files',
    'ls-remote',
    'merge',
    'mv',
    'notes',
    'pull',
    'push',
    'range-diff',
    'rebase',
    'reflog',
    'remote',
    'reset',
    'restore',
    'revert',
    'rev-parse',
    'rm',
    'shortlog',
    'show',
    'stash',
    'status',
    'submodule',
    'switch',
    'tag',
    'worktree',
  ]),
  npm: new Set([
    'access',
    'adduser',
    'audit',
    'bugs',
    'cache',
    'ci',
    'completion',
    'config',
    'create',
    'dedupe',
    'deprecate',
    'diff',
    'dist-tag',
    'docs',
    'doctor',
    'edit',
    'exec',
    'explain',
    'explore',
    'find-dupes',
    'fund',
    'help',
    'hook',
    'init',
    'install',
    'install-ci-test',
    'install-test',
    'link',
    'login',
    'logout',
    'ls',
    'org',
    'outdated',
    'owner',
    'pack',
    'ping',
    'pkg',
    'prefix',
    'profile',
    'prune',
    'publish',
    'query',
    'rebuild',
    'repo',
    'restart',
    'root',
    'run',
    'run-script',
    'search',
    'set-script',
    'shrinkwrap',
    'star',
    'stars',
    'start',
    'stop',
    'team',
    'test',
    'token',
    'uninstall',
    'unpublish',
    'unstar',
    'update',
    'version',
    'view',
    'whoami',
  ]),
  yarn: new Set([
    'add',
    'autoclean',
    'bin',
    'cache',
    'check',
    'config',
    'create',
    'generate-lock-entry',
    'global',
    'help',
    'import',
    'info',
    'init',
    'install',
    'licenses',
    'link',
    'list',
    'login',
    'logout',
    'outdated',
    'owner',
    'pack',
    'policies',
    'publish',
    'remove',
    'run',
    'tag',
    'team',
    'test',
    'unlink',
    'unplug',
    'upgrade',
    'upgrade-interactive',
    'version',
    'versions',
    'why',
    'workspace',
    'workspaces',
  ]),
  pnpm: new Set([
    'add',
    'audit',
    'create',
    'dedupe',
    'deploy',
    'dlx',
    'env',
    'exec',
    'fetch',
    'import',
    'init',
    'install',
    'install-test',
    'licenses',
    'link',
    'list',
    'ls',
    'outdated',
    'pack',
    'patch',
    'patch-commit',
    'prune',
    'publish',
    'rebuild',
    'remove',
    'root',
    'run',
    'server',
    'setup',
    'store',
    'test',
    'uninstall',
    'unlink',
    'update',
    'why',
  ]),
  docker: new Set([
    'attach',
    'build',
    'commit',
    'compose',
    'container',
    'context',
    'cp',
    'create',
    'diff',
    'events',
    'exec',
    'export',
    'history',
    'image',
    'images',
    'import',
    'info',
    'inspect',
    'kill',
    'load',
    'login',
    'logout',
    'logs',
    'manifest',
    'network',
    'node',
    'pause',
    'plugin',
    'port',
    'ps',
    'pull',
    'push',
    'rename',
    'restart',
    'rm',
    'rmi',
    'run',
    'save',
    'search',
    'secret',
    'service',
    'stack',
    'start',
    'stats',
    'stop',
    'swarm',
    'system',
    'tag',
    'top',
    'trust',
    'unpause',
    'update',
    'version',
    'volume',
    'wait',
  ]),
  pip: new Set([
    'install',
    'download',
    'uninstall',
    'freeze',
    'inspect',
    'list',
    'show',
    'check',
    'config',
    'search',
    'cache',
    'index',
    'wheel',
    'hash',
    'completion',
    'debug',
    'help',
  ]),
  pip3: new Set([
    'install',
    'download',
    'uninstall',
    'freeze',
    'inspect',
    'list',
    'show',
    'check',
    'config',
    'search',
    'cache',
    'index',
    'wheel',
    'hash',
    'completion',
    'debug',
    'help',
  ]),
  cargo: new Set([
    'add',
    'bench',
    'build',
    'check',
    'clean',
    'clippy',
    'doc',
    'fetch',
    'fix',
    'fmt',
    'generate-lockfile',
    'init',
    'install',
    'locate-project',
    'login',
    'metadata',
    'new',
    'owner',
    'package',
    'pkgid',
    'publish',
    'read-manifest',
    'remove',
    'report',
    'run',
    'rustc',
    'rustdoc',
    'search',
    'test',
    'tree',
    'uninstall',
    'update',
    'vendor',
    'verify-project',
    'version',
    'yank',
  ]),
  kubectl: new Set([
    'annotate',
    'api-resources',
    'api-versions',
    'apply',
    'attach',
    'auth',
    'autoscale',
    'certificate',
    'cluster-info',
    'completion',
    'config',
    'cordon',
    'cp',
    'create',
    'debug',
    'delete',
    'describe',
    'diff',
    'drain',
    'edit',
    'events',
    'exec',
    'explain',
    'expose',
    'get',
    'kustomize',
    'label',
    'logs',
    'patch',
    'plugin',
    'port-forward',
    'proxy',
    'replace',
    'rollout',
    'run',
    'scale',
    'set',
    'taint',
    'top',
    'uncordon',
    'version',
    'wait',
  ]),
  make: new Set([]), // make targets are positional, not subcommands （make のターゲットは位置引数であり、サブコマンドではない）
};

/** Docker multi-level sub-command support (e.g., `docker compose up`). （Docker の多段サブコマンド対応（例: `docker compose up`）。） */
const DOCKER_COMPOSE_SUBCOMMANDS = new Set([
  'build',
  'config',
  'cp',
  'create',
  'down',
  'events',
  'exec',
  'images',
  'kill',
  'logs',
  'ls',
  'pause',
  'port',
  'ps',
  'pull',
  'push',
  'restart',
  'rm',
  'run',
  'start',
  'stop',
  'top',
  'unpause',
  'up',
  'version',
  'wait',
  'watch',
]);

// ---------------------------------------------------------------------------
// Parser Singleton
// （パーサーのシングルトン）
// ---------------------------------------------------------------------------

// 【補足】モジュールスコープの変数でシングルトンを保持している（Java の static フィールド相当）。
// initPromise は初期化中の Promise を共有し、同時に複数の呼び出しが来ても WASM のロードを
// 1 回だけにするためのもの（二重初期化の防止）。
let parserInstance: Parser | null = null;
let bashLanguage: Parser.Language | null = null;
let parserClass: typeof Parser;
let initPromise: Promise<void> | null = null;
/** Set to true permanently once WASM initialisation fails. （WASM の初期化に失敗したら以後ずっと true にする。） */
let parserInitFailed = false;

/**
 * Initialise the tree-sitter Parser singleton.
 * Safe to call multiple times – only the first call does real work.
 *
 * 日本語
 * tree-sitter パーサーのシングルトンを初期化する。
 * 何度呼んでも安全 — 実際の処理を行うのは最初の呼び出しだけ。
 *
 * 【補足】手順:
 *   1. 既に初期化済みなら即 return。恒久的に失敗済みなら例外（呼び出し側は正規表現版へフォールバック）。
 *   2. 初期化中なら同じ initPromise を返して完了を待たせる。
 *   3. web-tree-sitter 本体と tree-sitter-bash の 2 つの WASM を読み込み、Parser を生成する。
 *   4. 失敗時は状態を破棄して parserInitFailed = true にし、以後の再試行をしない。
 * packages/core/src/index.ts から initShellAstParser として公開され、
 * packages/cli/src/ui/opentui/start-opentui-ui.tsx の起動処理で事前ウォームアップに使われる。
 */
export async function initParser(): Promise<void> {
  if (parserInstance) return;
  // Once init has permanently failed, skip retrying to prevent hangs.
  // 初期化が恒久的に失敗した後は、ハングを防ぐため再試行しない。
  if (parserInitFailed)
    throw new Error(
      'tree-sitter WASM failed to initialise; using regex-based fallback',
    );
  if (initPromise) return initPromise;

  initPromise = (async () => {
    // Dynamically import the web-tree-sitter runtime to minimize synchronous bundle size.
    // 同期的に読み込まれるバンドルサイズを最小化するため、web-tree-sitter ランタイムは動的 import する。
    const { default: ParserClass } = (await import(
      'web-tree-sitter'
    )) as unknown as { default: typeof Parser };

    const treeSitterWasm = await loadWasmBinary(
      () => import('web-tree-sitter/tree-sitter.wasm?binary' as string),
      'web-tree-sitter/tree-sitter.wasm',
    );
    await ParserClass.init({ wasmBinary: treeSitterWasm });
    const bashWasm = await loadWasmBinary(
      () =>
        import('tree-sitter-wasms/out/tree-sitter-bash.wasm?binary' as string),
      'tree-sitter-wasms/out/tree-sitter-bash.wasm',
    );
    bashLanguage = await ParserClass.Language.load(bashWasm);
    parserClass = ParserClass;
    parserInstance = new ParserClass();
    parserInstance.setLanguage(bashLanguage);
  })().catch((err: unknown) => {
    const failedParser = parserInstance;
    parserInstance = null;
    bashLanguage = null;
    // Mark as permanently failed so callers can use the regex fallback
    // instead of retrying (which could cause the agent to hang).
    //
    // 日本語
    // 恒久的な失敗として記録し、呼び出し側が再試行（エージェントのハングにつながりうる）ではなく
    // 正規表現ベースのフォールバックを使えるようにする。
    parserInitFailed = true;
    initPromise = null;
    try {
      failedParser?.delete();
    } catch {
      // Preserve the initialization error.
      // 初期化時のエラーの方を保持する（delete の失敗は握りつぶす）。
    }
    throw err;
  });

  return initPromise;
}

/**
 * Parse a shell command string into a tree-sitter Tree.
 * Initialises the parser lazily if needed.
 *
 * 日本語
 * シェルコマンド文字列を tree-sitter の構文木（Tree）にパースする。
 * 必要に応じてパーサーを遅延初期化する。
 *
 * 【補足】返された Tree は WASM 側のメモリを持つため、呼び出し側が使用後に tree.delete() で
 * 解放する必要がある（JS の GC では回収されない）。
 * パースが例外になった場合は、WASM パーサーが壊れた可能性があるので古いインスタンスを破棄し、
 * 新しいインスタンスに差し替える。差し替えにも失敗したら parserInitFailed = true にして
 * 以後は正規表現版フォールバックに切り替える。いずれの場合も元の例外は再送出する。
 * 末尾の `!` は非 null アサーション（null でないことをコンパイラに断言する TS 構文）。
 */
export async function parseShellCommand(command: string): Promise<Parser.Tree> {
  await initParser();
  const parser = parserInstance!;
  try {
    return parser.parse(command);
  } catch (error) {
    parserInstance = null;
    let replacement: Parser | null = null;
    try {
      replacement = new parserClass();
      replacement.setLanguage(bashLanguage);
      parserInstance = replacement;
    } catch {
      try {
        replacement?.delete();
      } catch {
        // Preserve the parse error.
        // パース時のエラーの方を保持する。
      }
      bashLanguage = null;
      parserInitFailed = true;
      initPromise = null;
    } finally {
      parser.delete();
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// AST Helpers
// （AST ヘルパー）
// ---------------------------------------------------------------------------

type SyntaxNode = Parser.SyntaxNode;

// 【補足】変数展開を表す tree-sitter-bash のノード型（$VAR / ${VAR} / $((...))）。
// 展開結果は実行時まで分からないため、引数に含まれると判定を 'unknown' に倒す材料になる。
const SHELL_EXPANSION_TYPES = new Set(
  'simple_expansion expansion arithmetic_expansion'.split(' '),
);
// 【補足】子に複数の文（statement）を持つだけのノード型。これらは子の安全性を合成して判定する。
const CHILD_STATEMENT =
  /^(?:pipeline|list|subshell|compound_statement|negated_command)$/;
/**
 * Collect all descendant nodes of given types. （指定した型の子孫ノードをすべて集める。）
 * 【補足】再帰ではなく明示的なスタックで深さ優先探索する（【推測】深いネストでのスタックオーバーフロー回避）。
 * outermostOnly=true の場合、一致したノードの内側には潜らない（最も外側のものだけ集める）。
 */
function collectDescendants(
  node: SyntaxNode,
  types: Set<string>,
  outermostOnly = false,
): SyntaxNode[] {
  const result: SyntaxNode[] = [];
  const stack: SyntaxNode[] = [node];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (types.has(current.type)) {
      result.push(current);
      if (outermostOnly) continue;
    }
    for (let i = current.childCount - 1; i >= 0; i--) {
      stack.push(current.child(i)!);
    }
  }
  return result;
}

/**
 * Extract the command_name text from a `command` node.
 * Handles leading variable_assignment(s) gracefully.
 *
 * 日本語
 * `command` ノードから command_name のテキストを取り出す。
 * 先頭に変数代入（`FOO=1 cmd`）があってもうまく扱う。
 * 【補足】小文字化して返す。呼び出し側は元の表記（rawRoot）と比べ、大文字混在（`Rm` 等）を
 * 'unknown' 扱いにしている（evaluateCommandSafety 参照）。
 */
function getCommandName(commandNode: SyntaxNode): string | null {
  const nameNode = commandNode.childForFieldName('name');
  if (!nameNode) return null;
  return nameNode.text.toLowerCase();
}

/**
 * Argument node extraction using field name iteration.
 *
 * 日本語
 * フィールド名を順に調べて引数ノードを抽出する。
 * 【補足】tree-sitter の文法では引数ノードに 'argument' というフィールド名が付く。
 * リダイレクトや変数代入は除外され、純粋な引数だけが順序どおり返る。
 */
function getArgumentNodes(commandNode: SyntaxNode): SyntaxNode[] {
  const args: SyntaxNode[] = [];
  for (let i = 0; i < commandNode.childCount; i++) {
    const fieldName = commandNode.fieldNameForChild(i);
    if (fieldName === 'argument') {
      args.push(commandNode.child(i)!);
    }
  }
  return args;
}

/**
 * Strip outer quotes from a token text.
 * tree-sitter preserves quotes in argument text (e.g., `'s/foo/bar/e'`),
 * but for pattern matching we need the unquoted content.
 *
 * 日本語
 * トークンテキストの外側の引用符を取り除く。
 * tree-sitter は引数テキストに引用符を残したまま返す（例: `'s/foo/bar/e'`）が、
 * パターン照合には引用符を除いた中身が必要。
 */
function stripOuterQuotes(text: string): string {
  if (text.length >= 2) {
    if (
      (text.startsWith("'") && text.endsWith("'")) ||
      (text.startsWith('"') && text.endsWith('"'))
    ) {
      return text.slice(1, -1);
    }
  }
  return text;
}

// 【補足】引数ノードが変数展開やグロブ／ブレース展開などを含むか（＝実行時の実際の引数が
// 静的に確定しないか）を判定する。含む場合、引数を検査する系のコマンドは 'unknown' に倒される。
function hasShellExpansion(node: SyntaxNode): boolean {
  return (
    collectDescendants(node, SHELL_EXPANSION_TYPES).length > 0 ||
    (['word', 'concatenation'].includes(node.type) &&
      hasShellPatternExpansion(node.text))
  );
}

// 【補足】複数の判定結果を合成する。優先順位は write > unknown > read-only。
// つまり 1 つでも write があれば全体が write、1 つでも unknown があれば unknown になる
// （パイプや && で繋いだコマンド全体の判定に使う）。`...results` は可変長引数（Java の varargs 相当）。
function mergeSafety(...results: ShellCommandSafety[]): ShellCommandSafety {
  if (results.includes('write')) return 'write';
  if (results.includes('unknown')) return 'unknown';
  return 'read-only';
}

// 【補足】`--`（オプション終端）より前の引数だけを返す。`--` 以降はファイル名などの位置引数で、
// `-` で始まってもオプションではないため、オプション検査の対象から外すのに使う。
function beforeTerminator(args: string[]): string[] {
  const end = args.indexOf('--');
  return args.slice(0, end < 0 ? args.length : end);
}

// 【補足】--help / --version が（オプションとして）指定されているか。指定されていると本来の
// 動作をせず説明を出すだけの可能性があるが、【推測】ツールによっては無視されることもあるため、
// 呼び出し側では read-only でも write でもなく 'unknown' に倒す材料として使う。
// valueOptions に挙げたオプションの直後の値（例: `-o --help`）は除外する。
function hasHelp(args: string[], valueOptions: string[] = []): boolean {
  return beforeTerminator(args).some(
    (arg, index, options) =>
      /^(?:--help|--version)$/i.test(arg) &&
      !valueOptions.includes(options[index - 1]!),
  );
}

// 【補足】valueOption に一致するオプションの直後の「値」を取り除いた引数列を返す。
// 例: ['-m', '--help', '-a'] → ['-m', '-a']（コミットメッセージ "--help" をフラグと誤認しない）。
function withoutOptionValues(args: string[], valueOption: RegExp): string[] {
  const result: string[] = [];
  for (let i = 0; i < args.length; i++) {
    result.push(args[i]!);
    if (valueOption.test(args[i]!)) i++;
  }
  return result;
}

// 【補足】`-o <file>` / `-o<file>` / `--output <file>` / `--output=<file>` のような出力先指定を検出する。
// 出力先あり → 'write'、値が欠けている → 'unknown'、指定なし → null（判定に影響しない）。
// long/short でどちらの形式を見るかを切り替える（例: git diff は --output のみ、tree は -o のみ）。
function evaluateOutputOption(args: string[], long = true, short = true) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') break;
    if ((short && arg === '-o') || (long && arg === '--output')) {
      return args[i + 1] ? 'write' : 'unknown';
    }
    if (short && arg.startsWith('-o') && arg.length > 2) return 'write';
    if (long && arg.startsWith('--output=')) {
      return arg.length > 9 ? 'write' : 'unknown';
    }
  }
  return null;
}

// 【補足】git コマンドの安全性判定。手順:
//   1. 引数なし / --version は read-only（`--help` 単独も read-only）。先頭がオプション
//      （例: `git -c x=y ...`）は unknown（【推測】-c 等で設定を注入すると任意コマンド実行になりうるため）。
//   2. invokesHelper: 外部ヘルパー起動オプションや、署名検証を伴う %G? 系フォーマット等の有無。
//   3. 書き込み系サブコマンドは write。ただし --help や --dry-run 付き（add/clean/mv/push/rm は -n も）は unknown。
//   4. 読み取り系リストに無いサブコマンドは unknown。
//   5. diff/log/show の --output は出力ファイルへの書き込み扱い（値が欠ければ unknown）。
//      blame の --output は unknown。
//   6. remote と branch はアクション／フラグ次第で読み取りにも書き込みにもなるので個別に判定。
// 呼び出し元: evaluateCommandSafety()。
function evaluateGitSafety(args: string[]): ShellCommandSafety {
  const first = args[0];
  if (!first || first === '--version') return 'read-only';
  if (first === '--help') return args.length === 1 ? 'read-only' : 'unknown';
  if (first.startsWith('-')) return 'unknown';
  const subcommand = first.toLowerCase();
  const rest = args.slice(1);
  const options = beforeTerminator(rest);
  const invokesHelper =
    options.some((arg) => GIT_EXTERNAL_HELPER_OPTION.test(arg)) ||
    (subcommand === 'grep' && options.some((arg) => arg.startsWith('-O'))) ||
    (['log', 'show'].includes(subcommand) &&
      options.some((arg) => /%G[?GKFPST]/.test(arg)));
  if (WRITE_GIT_SUBCOMMAND.test(subcommand)) {
    const effectiveArgs =
      subcommand === 'commit'
        ? withoutOptionValues(rest, GIT_COMMIT_VALUE_OPTION)
        : rest;
    const effectiveOptions = beforeTerminator(effectiveArgs);
    const help = hasHelp(effectiveArgs);
    const dryRun =
      effectiveOptions.includes('--dry-run') ||
      (effectiveOptions.includes('-n') &&
        ['add', 'clean', 'mv', 'push', 'rm'].includes(subcommand));
    return help || dryRun ? 'unknown' : 'write';
  }
  if (!READ_ONLY_GIT_SUBCOMMANDS.has(subcommand)) return 'unknown';
  if (['diff', 'log', 'show'].includes(subcommand)) {
    const output = evaluateOutputOption(rest, true, false);
    if (output) return output;
  }
  if (
    subcommand === 'blame' &&
    beforeTerminator(rest).some((arg) => /^--output(?:=|$)/.test(arg))
  )
    return 'unknown';
  if (subcommand !== 'branch' && hasHelp(rest)) return 'unknown';
  if (subcommand === 'remote') {
    const action = rest.find((arg) => !arg.startsWith('-'))?.toLowerCase();
    if (!action) return invokesHelper ? 'unknown' : 'read-only';
    if (['show', 'get-url'].includes(action))
      return rest.some((arg) =>
        /^(?:add|remove|rm|rename|set-branches|set-head|set-url|update|prune)$/i.test(
          arg,
        ),
      ) || invokesHelper
        ? 'unknown'
        : 'read-only';
    if (WRITE_GIT_REMOTE_ACTION.test(action)) return 'write';
    if (action === 'prune')
      return rest.some((arg) => ['-n', '--dry-run'].includes(arg))
        ? 'unknown'
        : 'write';
    return 'unknown';
  }
  if (subcommand === 'branch') {
    const actions = withoutOptionValues(rest, /^--(?:format|sort)$/);
    const actionOptions = beforeTerminator(actions);
    if (hasHelp(actions)) return 'unknown';
    if (actions.some((arg) => WRITE_GIT_BRANCH_FLAG.test(arg)))
      return actionOptions.some((arg) => WRITE_GIT_BRANCH_FLAG.test(arg))
        ? 'write'
        : 'unknown';
    if (actions.length !== rest.length) return 'unknown';
    const lists = actionOptions.some((arg) => GIT_BRANCH_LIST_FLAG.test(arg));
    if (lists) return 'read-only';
    if (rest.some((arg) => !arg.startsWith('-'))) return 'write';
    if (rest.includes('--')) return 'unknown';
    if (invokesHelper) return 'unknown';
    return rest.length === 0 ? 'read-only' : 'unknown';
  }
  if (invokesHelper) return 'unknown';
  return 'read-only';
}

// 【補足】find コマンドの安全性判定。-delete や -fprint 系は write。-exec/-execdir/-ok/-okdir は
// 起動されるコマンドを取り出し、書き込み系なら write、kill 系なら processSafety() で判定し、
// それ以外は unknown（任意コマンド実行になりうるため）。値を取る述語は値を読み飛ばす。
function evaluateFindSafety(args: string[]): ShellCommandSafety {
  let result: ShellCommandSafety = 'read-only';
  for (let i = 0; i < args.length; i++) {
    const lower = args[i]!.toLowerCase();
    if (lower === '--') return mergeSafety(result, 'unknown');
    if (/^--(?:help|version)$/.test(lower)) return 'unknown';
    if (FIND_VALUE_PREDICATE.test(lower)) {
      if (!args[++i]?.match(/^[^-]/)) result = mergeSafety(result, 'unknown');
      continue;
    }
    if (lower === '-delete') {
      result = 'write';
      continue;
    }
    if (BLOCKED_FIND_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
      result = 'write';
      i += lower.startsWith('-fprintf') ? 2 : 1;
      continue;
    }
    if (['-exec', '-execdir', '-ok', '-okdir'].includes(lower)) {
      const invoked = args[i + 1]?.toLowerCase();
      let end = -1;
      for (let index = i + 2; index < args.length; index++) {
        if ([';', '\\;', '+'].includes(args[index]!)) {
          end = index;
          break;
        }
      }
      const invokedArgs = args.slice(i + 2, end < 0 ? undefined : end);
      let nested: Safety = 'unknown';
      if (invoked && WRITE_ROOT_COMMAND.test(invoked))
        nested = hasHelp(invokedArgs) ? 'unknown' : 'write';
      else if (invoked && /^(kill|killall|pkill)$/.test(invoked))
        nested = processSafety(invoked, invokedArgs);
      result = mergeSafety(result, nested);
      i = end < 0 ? args.length : end;
    }
  }
  return result;
}

// 【補足】sed / awk はスクリプト内容（sed の w コマンドや -i、awk の system() 等）の解析が必要なため、
// shell-safety-rules.ts の共通実装に委譲する（正規表現版チェッカーと同じ規則を共有するため）。
function evaluateSedSafety(args: string[]): ShellCommandSafety {
  return classifySedCommandSafety(args);
}

function evaluateAwkSafety(args: string[]): ShellCommandSafety {
  return classifyAwkCommandSafety(args);
}

// 【補足】uniq は `uniq [INPUT [OUTPUT]]` の形式で、2 つ目の位置引数が出力ファイルになる。
// 位置引数が 2 つ以上なら write、そうでなければ read-only。値オプションの値が欠けていたら unknown。
function evaluateUniqSafety(args: string[]): ShellCommandSafety {
  let positional = 0;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') {
      return args.length - i + positional > 2 ? 'write' : 'read-only';
    } else if (UNIQ_VALUE_OPTIONS.has(arg)) {
      if (!args[++i]) return 'unknown';
    } else if (arg === '-' || !arg.startsWith('-')) positional++;
  }
  return positional >= 2 ? 'write' : 'read-only';
}

// 【補足】kill / killall / pkill の判定。プロセスを終了させる操作は副作用があるので基本は write。
// ただし次のような「実際にはシグナルを送らない／判定できない」ケースは unknown にする:
//   - 引数なし・ヘルプ・バージョン表示
//   - シグナル一覧表示（-l, -L, --list, --table）
//   - シグナル 0（プロセス存在確認のみ。-0, -s 0, --signal=0 など）
//   - オプションやシグナル値にシェルのメタ文字（$ ` * ? など）を含み静的に確定しない
function processSafety(root: string, args: string[]): Safety {
  const options = beforeTerminator(args);
  const signalZero = /^(?:SIG)?0+$/i;
  const signalValueOptions = [
    '--signal',
    ...(root === 'pkill' ? [] : ['-s']),
    ...(root === 'kill' ? ['-n'] : []),
  ];
  if (
    args.length === 0 ||
    hasHelp(args) ||
    options.some((arg) => ['-h', '-V', '-help', '-version'].includes(arg))
  )
    return 'unknown';
  if (
    options.some(
      (arg, index) =>
        (/[$`*?()[\]{}]/.test(arg) &&
          (arg.startsWith('-') ||
            signalValueOptions.includes(options[index - 1]!))) ||
        /^-(?:[lL0]|-(?:.*list|table)(?:=|$))/.test(arg) ||
        (/^--signal=/.test(arg) && signalZero.test(arg.slice(9))) ||
        /^-(?:SIG)?0+$/i.test(arg) ||
        (root === 'kill' && /^-[sn](?:SIG)?0+$/i.test(arg)) ||
        (root === 'killall' && /^-s(?:SIG)?0+$/i.test(arg)) ||
        (index > 0 &&
          signalValueOptions.includes(options[index - 1]!) &&
          signalZero.test(arg)),
    )
  )
    return 'unknown';
  return 'write';
}

// 【補足】ノード内のコマンド置換 `$(...)` / バッククォート、プロセス置換 `<(...)` を評価する。
//   - 置換が無い場合: `${var@P}`（プロンプト展開。内部でコマンド置換を実行しうる）があれば unknown、
//     無ければ read-only。
//   - 置換がある場合: 中の文を再帰評価し、さらに最低でも unknown とする（置換の結果が
//     コマンド名や引数になると静的に判定できないため、read-only とは断定しない）。
function evaluateSubstitutions(node: SyntaxNode): ShellCommandSafety {
  const substitutions = collectDescendants(
    node,
    new Set(['command_substitution', 'process_substitution']),
    true,
  );
  if (substitutions.length === 0) {
    for (const expansion of collectDescendants(node, new Set(['expansion']))) {
      for (let i = 0; i < expansion.childCount - 1; i++) {
        if (
          expansion.child(i)?.type === '@' &&
          expansion.child(i + 1)?.type === 'P'
        ) {
          return 'unknown';
        }
      }
    }
    return 'read-only';
  }
  return mergeSafety(
    'unknown',
    ...substitutions
      .flatMap((substitution) => substitution.namedChildren)
      .map(evaluateStatementSafety),
  );
}

// 【補足】単一の `command` ノードの安全性判定（このファイルの中核）。処理の流れ:
//   1. ルートコマンド名で分岐（書き込み系 / kill 系 / git / find / sed / awk / sort・tree /
//      uniq / tee / dd / 対話的ページャ等 / その他）。
//   2. 引数を検査する系のコマンドで引数に変数展開等があれば、read-only を unknown に格下げ。
//   3. 書き込み判定でも --help 付きなら unknown（ただし個別関数で既に考慮済みのものは除く）。
//   4. `FOO=bar cmd` のような環境変数付き実行は最低でも unknown（write はそのまま）
//      （【推測】PAGER や GIT_* 等で挙動が変わりうるため）。
//   5. リダイレクトとコマンド置換の判定を mergeSafety で合成して返す。
// 呼び出し元: evaluateStatementSafety()。
function evaluateCommandSafety(commandNode: SyntaxNode): ShellCommandSafety {
  const rawRoot = commandNode.childForFieldName('name')?.text;
  const root = getCommandName(commandNode);
  const argNodes = getArgumentNodes(commandNode);
  const args = argNodes.map((node) => stripOuterQuotes(node.text));
  let result: ShellCommandSafety;
  if (!root) result = 'read-only';
  else if (rawRoot !== root) result = 'unknown';
  else if (WRITE_ROOT_COMMAND.test(root)) {
    result = hasHelp(args) ? 'unknown' : 'write';
  } else if (/^(kill|killall|pkill)$/.test(root)) {
    result = processSafety(root, args);
  } else if (root === 'git') result = evaluateGitSafety(args);
  else if (root === 'find') result = evaluateFindSafety(args);
  else if (root === 'sed') result = evaluateSedSafety(args);
  else if (root === 'awk') result = evaluateAwkSafety(args);
  else if (root === 'sort' || root === 'tree') {
    result = evaluateOutputOption(args, root === 'sort') ?? 'read-only';
    if (hasHelp(args, ['-o', '--output'])) result = 'unknown';
    if (
      beforeTerminator(args).some(
        (arg) =>
          /^(?:--o|-[^-]+o)/.test(arg) ||
          (root === 'sort' && arg.startsWith('--co')),
      )
    ) {
      result = mergeSafety(result, 'unknown');
    }
  } else if (root === 'uniq') {
    result = hasHelp(args) ? 'unknown' : evaluateUniqSafety(args);
  } else if (root === 'tee') {
    const writesFile = args.some(
      (arg, index) => !arg.startsWith('-') || args[index - 1] === '--',
    );
    result = writesFile ? 'write' : 'unknown';
  } else if (root === 'dd') {
    result = args.some((arg) => arg.startsWith('of=')) ? 'write' : 'unknown';
  } else if (
    (root === 'printf' &&
      beforeTerminator(args).some((arg) => /^-[^-]*v/.test(arg))) ||
    ['less', 'more'].includes(root) ||
    (['rg', 'ripgrep'].includes(root) &&
      beforeTerminator(args).some((arg) =>
        /^(?:--(?:hostname-bin|pre)(?:=|$)|--search-zip$|-[^-]*z)/.test(arg),
      ))
  ) {
    result = 'unknown';
  } else {
    result = READ_ONLY_ROOT_COMMANDS.has(root) ? 'read-only' : 'unknown';
  }
  if (
    result === 'read-only' &&
    root &&
    /^(awk|find|git|printf|rg|ripgrep|sed|sort|tree|uniq)$/.test(root) &&
    argNodes.some((node) => hasShellExpansion(node))
  ) {
    result = 'unknown';
  }
  if (
    result === 'write' &&
    !['find', 'git', 'sed', 'sort', 'tree'].includes(root ?? '') &&
    hasHelp(args)
  )
    result = 'unknown';
  const hasEnvironment = commandNode.namedChildren.some(
    (child) => child.type === 'variable_assignment',
  );
  if (root && hasEnvironment) result = mergeSafety(result, 'unknown');
  return mergeSafety(
    result,
    evaluateRedirectionSafety(commandNode),
    ...commandNode.namedChildren
      .filter((child) => !child.type.endsWith('_redirect'))
      .map(evaluateSubstitutions),
  );
}

// 【補足】リダイレクトの安全性判定。`>` / `>>` 等のファイルへの書き込みは write。
// `>&` は `2>&1` のような fd 複製（数字や `-`）なら安全、ファイル名なら write、
// 展開を含んで行き先が確定しなければ unknown。リダイレクト先のコマンド置換も評価する。
function evaluateRedirectionSafety(node: SyntaxNode): ShellCommandSafety {
  let result: ShellCommandSafety = 'read-only';
  for (const redirect of node.namedChildren) {
    if (!redirect.type.endsWith('_redirect')) continue;
    result = mergeSafety(result, evaluateSubstitutions(redirect));
    if (redirect.type !== 'file_redirect') continue;
    const operator = redirect.children.find(
      (child) => child.type !== 'file_descriptor',
    );
    if (!operator) return 'unknown';
    if (WRITE_REDIRECT_OPERATORS.has(operator.type)) return 'write';
    if (operator.type === '>&') {
      const destination = redirect.childForFieldName('destination');
      if (!destination) return 'unknown';
      const target = stripOuterQuotes(destination.text);
      if (/^(?:\d+|-)$/.test(target)) continue;
      result = mergeSafety(
        result,
        /[$`*?()[\]{}]/.test(target) ? 'unknown' : 'write',
      );
    }
  }
  return result;
}

// 【補足】子の文をすべて評価して合成する。floor は結果の下限（'unknown' を渡すと最良でも unknown）。
function childrenSafety(node: SyntaxNode, floor: Safety = 'read-only'): Safety {
  return mergeSafety(floor, ...node.namedChildren.map(evaluateStatementSafety));
}

// 【補足】文（statement）ノード 1 つを評価する再帰の入口。ノード型ごとの扱い:
//   - command: evaluateCommandSafety
//   - pipeline/list/subshell/compound_statement/negated_command: 子を合成
//   - redirected_statement: 本体 + リダイレクトを合成
//   - 変数代入: 単独の代入文なら read-only（シェル変数の設定のみ）、他と組み合わさると unknown
//   - 関数定義: unknown
//   - それ以外（if/for/while/case 等）: 子を評価しつつ最低でも unknown
function evaluateStatementSafety(node: SyntaxNode): ShellCommandSafety {
  if (node.type === 'command') return evaluateCommandSafety(node);
  if (CHILD_STATEMENT.test(node.type)) return childrenSafety(node);
  if (node.type === 'redirected_statement')
    return mergeSafety(
      ...node.namedChildren
        .filter((child) => !child.type.endsWith('_redirect'))
        .map((child) => evaluateStatementSafety(child)),
      evaluateRedirectionSafety(node),
    );
  if (/^variable_assignments?$/.test(node.type))
    return mergeSafety(
      node.parent?.namedChildCount === 1 ? 'read-only' : 'unknown',
      evaluateSubstitutions(node),
    );
  if (node.type === 'function_definition') return 'unknown';
  return childrenSafety(node, 'unknown');
}

// 【補足】ローカル git 設定（.git/config）によって、一見読み取り専用の git diff / git status が
// 任意コマンドを実行しうるかを調べる（diff.external や core.fsmonitor に悪意あるコマンドを
// 仕込んだリポジトリ対策）。
//   - cd / pushd の後に git diff/status がある場合は、どのリポジトリの設定が効くか分からないので true。
//   - それ以外は cwd の設定を getLocalGitConfigRisk()（git-config-safety.ts）で調べる。
// true を返すと classifyInternal() は 'unknown' を返す。
function localGitConfigMakesCommandUnsafe(
  root: SyntaxNode,
  cwd: string,
): boolean {
  let changedDirectory = false;
  let usesDiff = false;
  let usesStatus = false;

  for (const command of collectDescendants(root, new Set(['command']))) {
    const name = getCommandName(command);
    if (name === 'cd' || name === 'pushd') {
      changedDirectory = true;
      continue;
    }
    if (name !== 'git') continue;
    const subcommand = stripOuterQuotes(
      getArgumentNodes(command)[0]?.text ?? '',
    ).toLowerCase();
    if (subcommand !== 'diff' && subcommand !== 'status') continue;
    if (changedDirectory) return true;
    usesDiff ||= subcommand === 'diff';
    usesStatus ||= subcommand === 'status';
  }

  if (!usesDiff && !usesStatus) return false;
  const risk = getLocalGitConfigRisk(cwd);
  return (usesDiff && risk.diffExternal) || (usesStatus && risk.fsmonitor);
}

// 【補足】AST が使えない時（正規表現フォールバック時）の上記判定の簡易版。文字列中に git が
// 現れれば、サブコマンドに関わらずローカル git 設定のリスクで判断する（より保守的）。
function fallbackGitConfigMakesCommandUnsafe(
  command: string,
  cwd: string,
): boolean {
  if (/\b(?:cd|pushd)\b[\s\S]*\bgit\b/i.test(command)) return true;
  if (!/\bgit\b/i.test(command)) return false;
  const risk = getLocalGitConfigRisk(cwd);
  return risk.diffExternal || risk.fsmonitor;
}

// 【補足】安全性分類の本体。手順:
//   1. パースし、空またはパースエラー（root.hasError）なら unknown。
//   2. トップレベルの各文を評価して合成する。
//   3. read-only でも行継続 `\` + 改行を含む場合は、それを除去した文字列でも再分類し、
//      結果が食い違えば unknown（行継続を使った判定すり抜けの防止）。
//   4. cwd が与えられていれば、ローカル git 設定による危険を確認する。
// try/finally で、成否に関わらず WASM 側の Tree を必ず解放している。
async function classifyInternal(
  command: string,
  cwd?: string,
): Promise<Safety> {
  const tree = await parseShellCommand(command);
  try {
    const root = tree.rootNode;
    if (root.namedChildCount === 0 || root.hasError) return 'unknown';
    const safety = mergeSafety(
      ...root.namedChildren.map(evaluateStatementSafety),
    );
    if (safety === 'read-only' && command.includes('\\\n')) {
      const normalizedSafety = await classifyInternal(
        command.replaceAll('\\\n', ''),
        cwd,
      );
      if (normalizedSafety !== 'read-only') return 'unknown';
    }
    if (safety !== 'read-only' || !cwd) return safety;
    return localGitConfigMakesCommandUnsafe(root, cwd)
      ? 'unknown'
      : 'read-only';
  } finally {
    tree.delete();
  }
}
// 【補足】公開 API: コマンドを 'read-only' / 'write' / 'unknown' に分類する。パーサー初期化失敗を
// 含むあらゆる例外は catch して 'unknown' を返す（正規表現版へのフォールバックはしない）。
// 呼び出し元: packages/core/src/core/plan-mode-shell-policy.ts、followup/speculationToolGate.ts。
// 下の ...InDirectory 版は cwd のローカル git 設定リスクも考慮する。
export async function classifyShellCommandSafety(
  command: string,
): Promise<ShellCommandSafety> {
  if (typeof command !== 'string' || !command.trim()) return 'unknown';
  return classifyInternal(command).catch(() => 'unknown');
}

export async function classifyShellCommandSafetyInDirectory(
  command: string,
  cwd: string,
): Promise<ShellCommandSafety> {
  if (typeof command !== 'string' || !command.trim()) return 'unknown';
  return classifyInternal(command, cwd).catch(() => 'unknown');
}

/**
 * AST-based check whether a shell command is read-only.
 *
 * Replaces the regex-based `isShellCommandReadOnly()` from shellReadOnlyChecker.ts.
 * This version uses tree-sitter-bash for accurate parsing of:
 *   - Compound commands (&&, ||, ;, |)
 *   - Redirections (>, >>)
 *   - Command substitution ($(), ``)
 *   - Sub-shells, heredocs, etc.
 *
 * 日本語
 * シェルコマンドが読み取り専用かを AST ベースで判定する。
 *
 * shellReadOnlyChecker.ts の正規表現ベースの `isShellCommandReadOnly()` を置き換えるもの。
 * この版は tree-sitter-bash を使い、次のものを正確にパースする:
 *   - 複合コマンド（&&, ||, ;, |）
 *   - リダイレクト（>, >>）
 *   - コマンド置換（$(), ``）
 *   - サブシェル、ヒアドキュメントなど
 *
 * 【補足】'unknown' も false になる（read-only と断定できたときだけ true）。
 * 呼び出し元: packages/core/src/permissions/permission-manager.ts（自動許可判定）。
 *
 * @param command - The shell command string to evaluate. （評価するシェルコマンド文字列）
 * @returns `true` if the command only performs read-only operations. （読み取り操作のみを行うなら `true`）
 */
export async function isShellCommandReadOnlyAST(
  command: string,
): Promise<boolean> {
  return isShellCommandReadOnlyInternal(command);
}

// 【補足】cwd 付き版。ローカル git 設定（diff.external / core.fsmonitor）による危険も考慮する。
// 呼び出し元: packages/core/src/tools/shell.ts、permissions/permission-manager.ts、
// memory/memory-scoped-agent-config.ts、packages/cli/src/serve/hosted-monitor-session.ts。
export async function isShellCommandReadOnlyASTInDirectory(
  command: string,
  cwd: string,
): Promise<boolean> {
  return isShellCommandReadOnlyInternal(command, cwd);
}

async function isShellCommandReadOnlyInternal(
  command: string,
  cwd?: string,
): Promise<boolean> {
  if (typeof command !== 'string' || !command.trim()) return false;

  // If the WASM parser is permanently unavailable (e.g. WASM file missing
  // after a symlinked install), fall back to the regex-based checker so the
  // agent remains functional instead of hanging or crashing.
  //
  // 日本語
  // WASM パーサーが恒久的に使えない場合（例: シンボリックリンク経由のインストールで WASM ファイルが
  // 見つからない）は、正規表現ベースのチェッカーにフォールバックし、エージェントがハングや
  // クラッシュせずに動き続けられるようにする。
  if (parserInitFailed) {
    return (
      isShellCommandReadOnly(command) &&
      !(cwd && fallbackGitConfigMakesCommandUnsafe(command, cwd))
    );
  }

  try {
    return (await classifyInternal(command, cwd)) === 'read-only';
  } catch {
    // Unexpected runtime failure (e.g. WASM init error on first call) –
    // fall back to the regex-based checker rather than propagating the error.
    //
    // 日本語
    // 予期しない実行時エラー（例: 初回呼び出し時の WASM 初期化エラー）の場合は、
    // エラーを伝播させずに正規表現ベースのチェッカーにフォールバックする。
    return (
      isShellCommandReadOnly(command) &&
      !(cwd && fallbackGitConfigMakesCommandUnsafe(command, cwd))
    );
  }
}

// ---------------------------------------------------------------------------
// Public API: extractCommandRules
// （公開 API としての extractCommandRules）
// ---------------------------------------------------------------------------

/**
 * Extract a simple command's root + subcommand from a `command` AST node.
 *
 * Returns a rule string following the minimum-scope principle:
 *   - root + known subcommand + `*` if there are remaining args
 *   - root + `*` if no known subcommand but has args
 *   - root only if the command has no args at all
 *
 * 日本語
 * `command` AST ノードから、単純コマンドのルート + サブコマンドを取り出す。
 *
 * 最小スコープの原則に従ったルール文字列を返す:
 *   - 既知のサブコマンドがあり残りの引数もあれば: ルート + サブコマンド + `*`
 *   - 既知のサブコマンドは無いが引数があれば: ルート + `*`
 *   - 引数がまったく無ければ: ルートのみ
 *
 * 【補足】先頭のフラグ（`-` で始まる引数）は読み飛ばしてからサブコマンドを探す
 * （例: `git -C dir status` は `git -C` が先頭フラグなので dir がサブコマンド候補になり、
 * 既知でないため `git *` になる）。サブコマンド部分は元の大文字小文字のまま出力する。
 */
function extractRuleFromCommand(commandNode: SyntaxNode): string | null {
  const rootName = getCommandName(commandNode);
  if (!rootName) return null;

  const argNodes = getArgumentNodes(commandNode);
  const argTexts = argNodes.map((n) => n.text);

  // Skip leading flags to find potential subcommand
  // 先頭のフラグを読み飛ばし、サブコマンド候補を探す
  let idx = 0;
  while (idx < argTexts.length && argTexts[idx]!.startsWith('-')) {
    idx++;
  }

  const knownSubs = KNOWN_SUBCOMMANDS[rootName];
  let rule = rootName;

  if (knownSubs && knownSubs.size > 0 && idx < argTexts.length) {
    const potentialSub = argTexts[idx]!.toLowerCase();
    if (knownSubs.has(potentialSub)) {
      rule = `${rootName} ${argTexts[idx]!}`;

      // Docker multi-level: docker compose <sub>
      // Docker の多段サブコマンド: docker compose <sub>
      if (
        rootName === 'docker' &&
        potentialSub === 'compose' &&
        idx + 1 < argTexts.length
      ) {
        const composeSub = argTexts[idx + 1]!.toLowerCase();
        if (DOCKER_COMPOSE_SUBCOMMANDS.has(composeSub)) {
          rule = `${rootName} compose ${argTexts[idx + 1]!}`;
          // Remaining args after compose sub
          // compose のサブコマンドの後に残りの引数がある場合
          if (idx + 2 < argTexts.length) {
            rule += ' *';
          }
          return rule;
        }
      }

      // Remaining args after subcommand
      // サブコマンドの後に残りの引数がある場合
      if (idx + 1 < argTexts.length) {
        rule += ' *';
      }
      return rule;
    }
  }

  // No known subcommand – if there are any args, append *
  // 既知のサブコマンドが無い — 引数が 1 つでもあれば * を付ける
  if (argTexts.length > 0) {
    rule += ' *';
  }

  return rule;
}

/**
 * Recursively extract rules from a statement node.
 * Handles pipeline, list, redirected_statement, etc.
 *
 * 日本語
 * 文ノードから再帰的にルールを抽出する。
 * pipeline、list、redirected_statement などを扱う。
 * 【補足】`.filter(Boolean)` は null を除去するイディオム。`as string[]` は型アサーション
 * （filter では型が絞り込まれないためコンパイラに型を教えている）。
 */
function extractRulesFromStatement(node: SyntaxNode): string[] {
  switch (node.type) {
    case 'command':
      return [extractRuleFromCommand(node)].filter(Boolean) as string[];

    case 'pipeline':
    case 'list':
    case 'compound_statement':
    case 'subshell': {
      const rules: string[] = [];
      for (const child of node.namedChildren) {
        rules.push(...extractRulesFromStatement(child));
      }
      return rules;
    }

    case 'redirected_statement': {
      const body = node.namedChildren[0];
      return body ? extractRulesFromStatement(body) : [];
    }

    case 'negated_command': {
      const inner = node.namedChildren[0];
      return inner ? extractRulesFromStatement(inner) : [];
    }

    case 'variable_assignment':
    case 'variable_assignments':
      // Pure assignments – no rule needed
      // 純粋な代入 — ルールは不要
      return [];

    default:
      // For complex constructs (if/while/for/case), try to extract from
      // named children conservatively
      //
      // 日本語
      // 複雑な構文（if/while/for/case）については、名前付きの子から保守的に抽出を試みる
      // 【注意: 実装との差異】コメントは「子から抽出を試みる」とあるが、実装は常に空配列を返し、
      // 何も抽出しない（結果として、そうした構文には「常に許可」ルールが作られない）。
      return [];
  }
}

/**
 * Extract minimum-scope wildcard permission rules from a shell command.
 *
 * Rules follow the minimum-scope principle:
 *   - Preserve root command + sub-command, replace arguments with `*`
 *   - Compound commands are split → separate rules for each part
 *   - No arguments → no wildcard suffix
 *
 * 日本語
 * シェルコマンドから、最小スコープのワイルドカード権限ルールを抽出する。
 *
 * ルールは最小スコープの原則に従う:
 *   - ルートコマンド + サブコマンドは残し、引数は `*` に置き換える
 *   - 複合コマンドは分割される → 各部分ごとに別のルール
 *   - 引数が無い → ワイルドカードの接尾辞を付けない
 *
 * 【補足】ユーザーが確認ダイアログで「常に許可」を選んだ際に保存する Bash(...) ルールの元になる。
 * 呼び出し元: packages/core/src/tools/shell.ts、tools/monitor.ts、tools/cron-create.ts、
 * services/cron-gate.ts。classify 系と違い、例外（パーサー初期化失敗など）は呼び出し側に伝播する。
 * また tree.delete() は try/finally ではないため、例外時には解放されない【推測: parse 成功後は
 * 例外が起きにくいため実害は小さい】。
 *
 * @param command - The full shell command string. （シェルコマンド文字列全体）
 * @returns Deduplicated list of permission rule strings. （重複を除いた権限ルール文字列のリスト）
 *
 * @example
 * extractCommandRules('git clone https://github.com/foo/bar.git')
 * // → ['git clone *']
 *
 * extractCommandRules('npm install express')
 * // → ['npm install *']
 *
 * extractCommandRules('npm outdated')
 * // → ['npm outdated']
 *
 * extractCommandRules('cat /etc/passwd')
 * // → ['cat *']
 *
 * extractCommandRules('git clone foo && npm install')
 * // → ['git clone *', 'npm install']
 *
 * extractCommandRules('ls -la /tmp')
 * // → ['ls *']
 *
 * extractCommandRules('docker compose up -d')
 * // → ['docker compose up *']
 */
export async function extractCommandRules(command: string): Promise<string[]> {
  if (typeof command !== 'string' || !command.trim()) return [];

  const tree = await parseShellCommand(command);
  const root = tree.rootNode;
  const rules: string[] = [];

  for (const stmt of root.namedChildren) {
    rules.push(...extractRulesFromStatement(stmt));
  }

  tree.delete();

  // Deduplicate while preserving order
  // 順序を保ったまま重複を除く（Set は挿入順を保持する）
  return [...new Set(rules)];
}

// ---------------------------------------------------------------------------
// Reset (for testing)
// （リセット（テスト用））
// ---------------------------------------------------------------------------

/**
 * Reset the parser singleton. Only intended for testing.
 *
 * 日本語
 * パーサーのシングルトンをリセットする。テスト専用。
 * 【補足】parserInitFailed も false に戻すため、フォールバック状態からの復帰にも使われる。
 * @internal
 */
export function _resetParser(): void {
  if (parserInstance) {
    parserInstance.delete();
    parserInstance = null;
  }
  bashLanguage = null;
  initPromise = null;
  parserInitFailed = false;
}

/**
 * Force the parser into the "init failed" state. Only intended for testing
 * fallback behaviour without actually breaking WASM loading.
 *
 * 日本語
 * パーサーを強制的に「初期化失敗」状態にする。実際に WASM の読み込みを壊さずに
 * フォールバック動作をテストするためだけのもの。
 * @internal
 */
export function _setParserFailedForTesting(): void {
  parserInitFailed = true;
  initPromise = null;
  if (parserInstance) {
    parserInstance.delete();
    parserInstance = null;
  }
  bashLanguage = null;
}
