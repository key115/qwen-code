/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI のエントリーポイント packages/cli/src/cli.ts を検証する単体テスト。
// cli.ts は packages/cli/index.ts（npm の bin から起動される）から runCliEntryPoint() として呼ばれ、
// 重い本体（llm.js の main()）を読み込む前に、argv を見て「高速経路（fast path）」へ振り分ける:
//   - resolveBootstrapRoute(): argv から 'help' / 'version' / 'serve' / 'mcp' / 'memory' /
//     'managed-runtime-worker' / 'session-send-mcp' / 'default' のどれで起動するかを判定する
//   - runCliEntry(): 判定結果に応じて各高速経路を実行するか、main() を呼ぶ
//   - handleCriticalError() / runCliEntryPoint(): 致命的エラーの表示と終了コード
//   - stampCliEntryEnv(): 子プロセスがこのビルドの CLI を呼べるよう QWEN_CODE_CLI を設定する
// テストの大部分は「旧実装（base）と同じ振り分けになるか（base parity）」を細かい argv で固定している。
// 振り分けを誤ると、ヘルプ表示のつもりがサブコマンド（例: mcp remove）を実行してしまう等の事故になるため。
// 重いモジュール（llm.js、serve 系、各種プロファイラー）は vi.mock で差し替えている。
import type { Argv } from 'yargs';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FatalError } from '@qwen-code/qwen-code-core';
import { AlreadyReportedError } from './utils/errors.js';
import { CHECKED_NODE_VERSION_ENV } from './utils/env-provenance.js';
import { TOP_LEVEL_HELP_OPTIONS } from './config/top-level-options.js';
import { commandMetadata } from './commands/command-metadata.js';
import {
  MCP_COMMANDS,
  TOP_LEVEL_COMMANDS,
  handleCriticalError,
  isExpectedPtyRaceError,
  resolveBootstrapRoute,
  runCliEntry,
  runCliEntryPoint,
  stampCliEntryEnv,
} from './cli.js';

// 【補足】vi.mock() のファクトリは import より先に実行される（巻き上げ）ため、そこで使うモック関数は
// vi.hoisted() で同様に先に生成しておく。各高速経路の行き先（main、serve、MCP ハンドラーなど）が
// 呼ばれたかどうかを、これらのモックで観測する。
const mocks = vi.hoisted(() => ({
  main: vi.fn(),
  tryRunServeFastPath: vi.fn(),
  installBundledChunkResolver: vi.fn(),
  initStartupProfiler: vi.fn(),
  initializeAcpStartupProfiler: vi.fn(),
  markAcpStartup: vi.fn(),
  initCpuProfiler: vi.fn(),
  mcpHandler: vi.fn(),
  mcpBuilder: vi.fn(),
  memoryHandler: vi.fn(),
  memoryImportHandler: vi.fn(),
  mcpListHandler: vi.fn(),
  mcpAddHandler: vi.fn(),
  mcpRemoveHandler: vi.fn(),
  getCliVersion: vi.fn(),
  installManagedNpmUpdate: vi.fn(),
  runWorkspaceRecoveryWorker: vi.fn(),
  runSessionSendMcp: vi.fn(),
  runManagedRuntimeAttestationWorker: vi.fn(),
  runManagedRuntimeBootstrap: vi.fn(),
}));

vi.mock('./serve/managed-runtime-bootstrap.js', () => ({
  runManagedRuntimeBootstrap: mocks.runManagedRuntimeBootstrap,
}));

vi.mock('./commands/agents/session-send-mcp-server.js', () => ({
  runSessionSendMcp: mocks.runSessionSendMcp,
}));

vi.mock('./serve/workspace-recovery-worker.js', () => ({
  runWorkspaceRecoveryWorker: mocks.runWorkspaceRecoveryWorker,
}));

vi.mock('./serve/managed-runtime-attestation-worker.js', () => ({
  runManagedRuntimeAttestationWorker: mocks.runManagedRuntimeAttestationWorker,
}));

vi.mock('./llm.js', () => ({
  main: mocks.main,
}));

vi.mock('./utils/bundled-chunk-resolver.js', () => ({
  installBundledChunkResolver: mocks.installBundledChunkResolver,
}));

vi.mock('./serve/fast-path.js', () => ({
  tryRunServeFastPath: mocks.tryRunServeFastPath,
}));

vi.mock('./utils/startupProfiler.js', () => ({
  initStartupProfiler: mocks.initStartupProfiler,
}));

vi.mock('./utils/acp-startup-profiler.js', () => ({
  initializeAcpStartupProfiler: mocks.initializeAcpStartupProfiler,
  markAcpStartup: mocks.markAcpStartup,
}));

vi.mock('./utils/cpuProfiler.js', () => ({
  initCpuProfiler: mocks.initCpuProfiler,
}));

vi.mock('./utils/version.js', () => ({
  getCliVersion: mocks.getCliVersion,
}));

vi.mock('./utils/managed-npm-update.js', () => ({
  installManagedNpmUpdate: mocks.installManagedNpmUpdate,
}));

// 【補足】本物の mcp コマンド定義の代わりに、list/add/remove だけを持つ yargs コマンドを用意する。
// mcp 高速経路（runMcpFastPath）が yargs でサブコマンドを解析し、正しいハンドラーを呼ぶかを検証するため。
vi.mock('./commands/mcp.js', () => ({
  mcpCommand: {
    command: 'mcp',
    describe: 'Manage MCP servers',
    builder: (yargs: Argv) => {
      mocks.mcpBuilder();
      return yargs
        .command({
          command: 'list',
          describe: 'List all configured MCP servers',
          handler: mocks.mcpListHandler,
        })
        .command({
          // Mirror the real add command's variadic tail and
          // `unknown-options-as-args` so version-looking server args are
          // captured into `args` exactly like production.
          //
          // 日本語
          // 本物の add コマンドと同じく可変長の末尾引数（[args...]）と
          // `unknown-options-as-args` を設定し、バージョンフラグに見えるサーバー引数も
          // 本番と全く同じように `args` へ取り込まれるようにする。
          command: 'add <name> <commandOrUrl> [args...]',
          describe: 'Add a server',
          builder: (subYargs: Argv) =>
            subYargs.parserConfiguration({
              'unknown-options-as-args': true,
              'populate--': true,
            }),
          handler: mocks.mcpAddHandler,
        })
        .command({
          command: 'remove <name>',
          describe: 'Remove a server',
          handler: mocks.mcpRemoveHandler,
        })
        .demandCommand(1, 'You need at least one command before continuing.');
    },
    handler: mocks.mcpHandler,
  },
}));

// 【補足】memory コマンドも同様に、'import codex' サブコマンドだけを持つ簡易定義に差し替える。
vi.mock('./commands/memory.js', () => ({
  memoryCommand: {
    command: 'memory',
    describe: 'Preview and import external memories',
    builder: (yargs: Argv) =>
      yargs
        .command({
          command: 'import codex',
          describe:
            'Preview Codex memory; explicitly confirm selected sections to consolidate',
          handler: mocks.memoryImportHandler,
        })
        .demandCommand(1, 'You need at least one command before continuing.')
        .version(false),
    handler: mocks.memoryHandler,
  },
}));

// 【補足】resolveBootstrapRoute() の振り分け判定を argv の具体例で網羅的に固定する describe。
// 判定の優先順位（cli.ts）: 1. バージョントークン（-v/--version）があれば 'version'
//   2. 全トークンが既知の安全な文法内で --help/-h があり、位置引数（コマンド）が無ければ 'help'
//   3. 先頭トークンが serve / memory / mcp / managed-runtime-worker / agents session-send-mcp なら各ルート
//   4. それ以外は 'default'（yargs のフルパーサーと main() で処理する「遅い経路」）
// 「値を取るフラグ（--model gpt-4 など）の値を位置引数と誤認しない」ことが随所で検証される。
describe('resolveBootstrapRoute', () => {
  // 【補足】基本の振り分け。'mcp --version' は 'version'、'mcp --help' は 'mcp'（mcp 高速経路が
  // mcp 用ヘルプを出す）になる点、agents join のような通常コマンドは 'default' になる点に注目。
  it('routes top-level help, version, serve, mcp, and the Runtime worker correctly', async () => {
    expect(resolveBootstrapRoute(['--help'])).toBe('help');
    expect(resolveBootstrapRoute(['--version'])).toBe('version');
    expect(resolveBootstrapRoute(['mcp', '--version'])).toBe('version');
    expect(resolveBootstrapRoute(['serve', '--help'])).toBe('serve');
    expect(resolveBootstrapRoute(['mcp', '--help'])).toBe('mcp');
    expect(resolveBootstrapRoute(['managed-runtime-worker'])).toBe(
      'managed-runtime-worker',
    );
    expect(
      resolveBootstrapRoute([
        'agents',
        'session-send-mcp',
        '--url',
        'http://127.0.0.1:4170/x/send',
      ]),
    ).toBe('session-send-mcp');
    expect(
      resolveBootstrapRoute(['agents', 'join', 'https://hub/join/w']),
    ).toBe('default');
  });

  // 【補足】argv 先頭にバンドル版のスクリプトパス（/repo/dist/cli.js 等）が混ざっていても、
  // それを位置引数（コマンド）とみなさず判定できることを検証する（Windows パスも含む）。
  it('keeps bundled entrypoint paths out of the route detection', async () => {
    expect(resolveBootstrapRoute(['/repo/dist/cli.js', '--help'])).toBe('help');
    expect(
      resolveBootstrapRoute(['C:\\repo\\dist\\cli.js', 'mcp', '--help']),
    ).toBe('mcp');
  });

  // 【補足】通常の起動（引数なし、プロンプト付き、先頭がフラグの mcp）は 'default'。
  // '--safe-mode mcp list' は先頭トークンが mcp でないため mcp 高速経路に入らない。
  it('falls back to the default route for normal interactive startup', async () => {
    expect(resolveBootstrapRoute([])).toBe('default');
    expect(resolveBootstrapRoute(['--model', 'gpt-4', 'Hello'])).toBe(
      'default',
    );
    expect(resolveBootstrapRoute(['--safe-mode', 'mcp', 'list'])).toBe(
      'default',
    );
  });

  // 【補足】'--model gpt-4' の 'gpt-4' のような、値を取るグローバルフラグの値を位置引数（コマンド）と
  // 誤認せず、'help' と判定できることを検証する。
  it('does not treat values for global flags as positional commands or bootstrap flags', () => {
    expect(resolveBootstrapRoute(['--model', 'gpt-4', '--help'])).toBe('help');
    expect(resolveBootstrapRoute(['-p', 'hello', '--help'])).toBe('help');
    expect(resolveBootstrapRoute(['--approval-mode', 'auto', '--help'])).toBe(
      'help',
    );
    expect(resolveBootstrapRoute(['--auth-type', 'qwen-oauth', '--help'])).toBe(
      'help',
    );
    expect(
      resolveBootstrapRoute(['--append-system-prompt', 'be brief', '--help']),
    ).toBe('help');
    expect(resolveBootstrapRoute(['--worktree', '--help'])).toBe('help');
    // A version token sitting in a value flag's value slot is skipped
    // (base parity) and the argv demotes to the full parser.
    //
    // 日本語
    // 値を取るフラグの値の位置にあるバージョントークンは読み飛ばされ（旧実装と同じ挙動）、
    // この argv はフルパーサー（遅い経路）へ回される。
    expect(resolveBootstrapRoute(['--model', '-v'])).toBe('default');
  });

  // 【補足】'--'（以降は全て位置引数とする区切り記号＝sentinel）と配列オプションの扱いが
  // yargs 本体の解析と一致することを検証する。
  it('matches yargs value scanning for sentinels and array options', () => {
    expect(resolveBootstrapRoute(['--worktree', '--', '--help'])).toBe(
      'default',
    );
    // Array options consume at most one token (matching yargs' command-
    // detection pass), so the second value reads as a positional and demotes
    // these to the slow path, which prints the same top-level options plus
    // the full parser's command/positional sections.
    //
    // 日本語
    // 配列オプションは（yargs のコマンド検出パスと同様に）最大 1 トークンしか消費しないため、
    // 2 つ目の値は位置引数として読まれ、これらは遅い経路へ回される。遅い経路でも同じ
    // トップレベルのオプション一覧が表示され、さらにフルパーサーのコマンド/位置引数の節が加わる。
    expect(
      resolveBootstrapRoute(['--extensions', 'ext1', 'ext2', '--help']),
    ).toBe('default');
    expect(
      resolveBootstrapRoute(['--include-directories', 'one', 'two', '--help']),
    ).toBe('default');
  });

  it('keeps base help routing when -- sits in a base value slot', () => {
    // The pre-PR scan skipped the token after its hardcoded value flags
    // unconditionally, even the `--` sentinel, so `qwen --model -- --help`
    // printed top-level help (exit 0) instead of booting the agent with
    // the literal prompt `--help`. Derived-only flags keep the conditional
    // skip (pinned above: the --worktree sentinel shape demotes).
    //
    // 日本語
    // 変更前のスキャンは、ハードコードされた値付きフラグの直後のトークンを、`--` 区切りであっても
    // 無条件に読み飛ばしていた。そのため `qwen --model -- --help` は、文字どおりのプロンプト
    // `--help` でエージェントを起動するのではなく、トップレベルのヘルプを表示していた（終了コード 0）。
    // 派生のみのフラグは条件付きの読み飛ばしを維持する（上で固定済み: --worktree と区切りの形は
    // 遅い経路へ回る）。
    expect(resolveBootstrapRoute(['--model', '--', '--help'])).toBe('help');
    expect(resolveBootstrapRoute(['--prompt', '--', '--help'])).toBe('help');
    expect(resolveBootstrapRoute(['--resume', '--', '-h'])).toBe('help');
    expect(resolveBootstrapRoute(['--output-format', '--', '-h'])).toBe('help');
    expect(resolveBootstrapRoute(['-p', '--', '-h'])).toBe('help');
    // A real positional after the sentinel still demotes on both paths.
    // （訳）区切りの後に本物の位置引数があれば、どちらの経路でも遅い経路へ回される。
    expect(resolveBootstrapRoute(['--model', '--', 'foo', '--help'])).toBe(
      'default',
    );
  });

  it('does not swallow command tokens after array-option values', () => {
    // yargs detects commands in an earlier pass where these options are
    // unknown and consume at most one token; the scanner must match, or a
    // command sitting after array values misfires the top-level help path.
    //
    // 日本語
    // yargs はこれらのオプションが未知として扱われる前段のパスでコマンドを検出し、その際
    // オプションは最大 1 トークンしか消費しない。スキャナーもこれに合わせないと、配列の値の後ろに
    // あるコマンドが見落とされ、誤ってトップレベルのヘルプ経路に入ってしまう。
    expect(resolveBootstrapRoute(['--extensions=a', 'serve', '--help'])).toBe(
      'default',
    );
    expect(
      resolveBootstrapRoute(['--extensions', 'a', 'serve', '--help']),
    ).toBe('default');
    expect(resolveBootstrapRoute(['-e', 'a', 'serve', '--help'])).toBe(
      'default',
    );
    expect(
      resolveBootstrapRoute(['--include-directories', 'x', 'mcp', '--help']),
    ).toBe('default');
    expect(
      resolveBootstrapRoute(['--fallback-model', 'm1', 'serve', '--help']),
    ).toBe('default');
  });

  it('consumes hidden value options and =-form values before route detection', () => {
    // Hidden options registered outside TOP_LEVEL_HELP_OPTIONS still take
    // values the scanner must skip over.
    //
    // 日本語
    // TOP_LEVEL_HELP_OPTIONS の外で登録された隠しオプションも値を取るので、
    // スキャナーはその値を読み飛ばす必要がある。
    expect(
      resolveBootstrapRoute(['--sandbox-session-id', 'uuid', '--help']),
    ).toBe('help');
    // The `=` form carries its value inside the token and consumes nothing
    // further, so `b` reads as a positional and demotes to the slow path;
    // with --help present the full parser boots and prints help before the
    // leftover tokens matter.
    //
    // 日本語
    // `=` 形式はトークン内に値を含み、それ以上トークンを消費しない。よって `b` は位置引数として
    // 読まれ遅い経路へ回る。--help があるので、残りのトークンが問題になる前に、
    // フルパーサーが起動してヘルプを表示する。
    expect(resolveBootstrapRoute(['--extensions=a', 'b', 'c', '--help'])).toBe(
      'default',
    );
    // Non-array `--flag=value` keeps its value inside the token: the next
    // token must NOT be consumed (consuming it would misroute this to
    // top-level help instead of the slow-path `serve --help`).
    //
    // 日本語
    // 配列でない `--flag=value` も値をトークン内に持つので、次のトークンを消費してはならない
    // （消費すると、遅い経路の `serve --help` ではなくトップレベルのヘルプへ誤って振り分けられる）。
    expect(resolveBootstrapRoute(['--model=gpt-4', 'serve', '--help'])).toBe(
      'default',
    );
  });

  it('keeps hidden boolean flags on the help fast path', () => {
    // The hidden boolean options registered inline in config.ts are part of
    // the known-safe grammar, so they must not demote a plain help argv to
    // the slow path (base served these on the fast path).
    //
    // 日本語
    // config.ts でインライン登録された隠しの真偽値オプションは、既知の安全な文法の一部なので、
    // 単純なヘルプ argv を遅い経路へ回してはならない（旧実装はこれらを高速経路で処理していた）。
    expect(resolveBootstrapRoute(['--experimental-acp', '--help'])).toBe(
      'help',
    );
    expect(resolveBootstrapRoute(['--experimental-skills', '--help'])).toBe(
      'help',
    );
  });

  it("skips version tokens sitting in a value flag's value slot (base parity)", () => {
    // Base's hasFlag skipped the token after every value-taking flag
    // unconditionally, so a `-v`/`--version` in the value slot was never
    // counted: `qwen -p -v -h` printed top-level help (exit 0) and
    // `qwen --model -v` demoted to the full parser. An unconditional
    // version intercept flipped every VALUE_FLAGS x {-v,--version} x
    // {-h,--help} shape from help to version; the restored skip returns
    // them to parity.
    //
    // 日本語
    // 旧実装の hasFlag は、値を取るすべてのフラグの直後のトークンを無条件に読み飛ばしていたので、
    // 値の位置にある `-v`/`--version` は数えられなかった。`qwen -p -v -h` はトップレベルの
    // ヘルプを表示し（終了コード 0）、`qwen --model -v` はフルパーサーへ回っていた。
    // バージョンを無条件に横取りすると、VALUE_FLAGS ×{-v,--version}×{-h,--help} の全組み合わせが
    // help から version に変わってしまったため、読み飛ばしを復元して旧実装と同じ結果に戻した。
    expect(resolveBootstrapRoute(['-p', '-v', '-h'])).toBe('help');
    expect(resolveBootstrapRoute(['--model', '-v', '--help'])).toBe('help');
    expect(resolveBootstrapRoute(['--resume', '-v', '--help'])).toBe('help');
    expect(resolveBootstrapRoute(['--model', '--version', '--help'])).toBe(
      'help',
    );
    expect(resolveBootstrapRoute(['-m', '--version', '-h'])).toBe('help');
    expect(resolveBootstrapRoute(['-r', '-v', '--help'])).toBe('help');
    expect(resolveBootstrapRoute(['--output-format', '-v', '--help'])).toBe(
      'help',
    );
    expect(resolveBootstrapRoute(['--model', '-v'])).toBe('default');
    // Version tokens outside any value slot still win, with or without
    // help siblings.
    // （訳）値の位置にないバージョントークンは、ヘルプ系トークンの有無にかかわらず優先される。
    expect(resolveBootstrapRoute(['-v', '--help'])).toBe('version');
    expect(resolveBootstrapRoute(['--version', '--help'])).toBe('version');
    expect(resolveBootstrapRoute(['foo', '-v', '--help'])).toBe('version');
    expect(resolveBootstrapRoute(['serve', '-v', '--help'])).toBe('version');
    expect(resolveBootstrapRoute(['mcp', '-v', '--help'])).toBe('version');
    // Help still wins when no exact version token exists.
    // （訳）完全一致のバージョントークンが無ければ、引き続きヘルプが優先される。
    expect(resolveBootstrapRoute(['--model', 'gpt-4', '--help'])).toBe('help');
    expect(resolveBootstrapRoute(['-p', 'hello', '-h'])).toBe('help');
  });

  it('intercepts version tokens in derived-only value-flag slots (base parity)', () => {
    // Base's hasFlag skipped value slots only for its hardcoded
    // 11-spelling set (BASE_VALUE_FLAGS). Flags added by the derived
    // VALUE_FLAGS (--worktree, --proxy, -e, --auth-type, --session-id,
    // --exclude-tools, --append-system-prompt, the hidden
    // --sandbox-session-id) did not consume their value slot in the base
    // scan, so a `-v`/`--version` sitting there WAS counted and base
    // printed the version. Skipping those slots here would drop the
    // intercept and corrupt real runs: `mcp add srv cmd --exclude-tools
    // -v` persisted excludeTools:["-v"], `mcp add srv cmd -e -v`
    // swallowed the `-v` env value, `--proxy -v mcp remove victim`
    // became an exit-1 Unknown argument instead of an exit-0 version
    // print, and `--worktree -v --help` printed help instead of the
    // version.
    //
    // 日本語
    // 旧実装の hasFlag が値の位置を読み飛ばしたのは、ハードコードされた 11 種の綴り
    // （BASE_VALUE_FLAGS）だけだった。派生の VALUE_FLAGS で追加されたフラグ（--worktree, --proxy,
    // -e, --auth-type, --session-id, --exclude-tools, --append-system-prompt, 隠しの
    // --sandbox-session-id）は旧スキャンで値の位置を消費しなかったため、そこにある `-v`/`--version` は
    // 数えられ、旧実装はバージョンを表示していた。ここでそれらの位置を読み飛ばすと横取りが外れ、
    // 実際の実行が壊れる: `mcp add srv cmd --exclude-tools -v` は excludeTools:["-v"] を保存し、
    // `mcp add srv cmd -e -v` は `-v` を環境変数の値として飲み込み、`--proxy -v mcp remove victim` は
    // 終了コード 0 のバージョン表示ではなく終了コード 1 の Unknown argument になり、
    // `--worktree -v --help` はバージョンではなくヘルプを表示していた。
    expect(
      resolveBootstrapRoute(['--proxy', '-v', 'mcp', 'remove', 'victim']),
    ).toBe('version');
    expect(
      resolveBootstrapRoute(['mcp', 'add', 'name', 'cmd', '-e', '-v']),
    ).toBe('version');
    expect(
      resolveBootstrapRoute([
        'mcp',
        'add',
        'srv',
        'cmd',
        '--exclude-tools',
        '-v',
      ]),
    ).toBe('version');
    expect(resolveBootstrapRoute(['--worktree', '-v', '--help'])).toBe(
      'version',
    );
    expect(resolveBootstrapRoute(['--exclude-tools', '-v', '--help'])).toBe(
      'version',
    );
    expect(resolveBootstrapRoute(['--auth-type', '-v'])).toBe('version');
    expect(resolveBootstrapRoute(['--session-id', '--version'])).toBe(
      'version',
    );
    expect(
      resolveBootstrapRoute(['--append-system-prompt', '-v', '--help']),
    ).toBe('version');
    expect(resolveBootstrapRoute(['--sandbox-session-id', '-v'])).toBe(
      'version',
    );
    // Base-set control: the 11 base spellings still skip their value
    // slot, unchanged by the derived-only fix above.
    //
    // 日本語
    // 対照群（旧実装のフラグ集合）: 旧実装の 11 種の綴りは、上の派生のみの修正の影響を受けず、
    // 引き続き値の位置を読み飛ばす。
    expect(resolveBootstrapRoute(['--model', '-v'])).toBe('default');
    expect(resolveBootstrapRoute(['-m', '--version', '-h'])).toBe('help');
    expect(resolveBootstrapRoute(['--resume', '-v', '--help'])).toBe('help');
  });

  it('prints the version for exact version tokens with hidden help states (base parity)', () => {
    // Base printed the version even when argv carries tokens that set the
    // help flag on the full parser — probed against the base binary:
    // `help -v`, `-v help`, `foo help -v`, `--help=true -v`, `--h -v`,
    // `-dh -v`, `-help -v`, `-sh --version`, `-h=true -v`, and
    // `--help=false -v` all printed the version. Demoting these shapes to
    // the full parser is exactly what executed subcommand handlers on
    // command-prefixed argv (`mcp remove victim -v help` deleted the
    // server), so the intercept owns every exact version token instead.
    //
    // 日本語
    // 旧実装は、フルパーサー上でヘルプフラグを立てるトークンが argv に含まれていても
    // バージョンを表示していた（旧バイナリで確認済み: `help -v`, `-v help`, `foo help -v`,
    // `--help=true -v`, `--h -v`, `-dh -v`, `-help -v`, `-sh --version`, `-h=true -v`,
    // `--help=false -v` はすべてバージョンを表示）。これらの形をフルパーサーへ回すことこそが、
    // コマンドで始まる argv でサブコマンドのハンドラーを実行させた原因だった
    // （`mcp remove victim -v help` がサーバーを削除した）。そのため完全一致の
    // バージョントークンはすべて横取りする。
    expect(resolveBootstrapRoute(['help', '-v'])).toBe('version');
    expect(resolveBootstrapRoute(['help', '--version'])).toBe('version');
    expect(resolveBootstrapRoute(['-v', 'help'])).toBe('version');
    expect(resolveBootstrapRoute(['foo', 'help', '-v'])).toBe('version');
    expect(resolveBootstrapRoute(['update', 'help', '-v'])).toBe('version');
    expect(resolveBootstrapRoute(['--help=true', '-v'])).toBe('version');
    expect(resolveBootstrapRoute(['--help=true', '--version'])).toBe('version');
    expect(resolveBootstrapRoute(['--h', '-v'])).toBe('version');
    expect(resolveBootstrapRoute(['-dh', '-v'])).toBe('version');
    expect(resolveBootstrapRoute(['-help', '-v'])).toBe('version');
    expect(resolveBootstrapRoute(['-sh', '--version'])).toBe('version');
    expect(resolveBootstrapRoute(['-h=true', '-v'])).toBe('version');
    expect(resolveBootstrapRoute(['-v', '-dh'])).toBe('version');
    expect(resolveBootstrapRoute(['--help=false', '-v'])).toBe('version');
    // Without an exact version token the help-state shapes still demote to
    // the slow path, which owns the final flag state.
    //
    // 日本語
    // 完全一致のバージョントークンが無ければ、ヘルプ状態を変える形は引き続き遅い経路へ回る。
    // 最終的なフラグの状態を決めるのは遅い経路（フルパーサー）である。
    expect(resolveBootstrapRoute(['--help=true'])).toBe('default');
    expect(resolveBootstrapRoute(['--h'])).toBe('default');
    expect(resolveBootstrapRoute(['-dh'])).toBe('default');
  });

  it('routes command-prefixed version argv to the version fast path', () => {
    // Command builders disable version via `.version(false)` (mcp, hooks,
    // extensions, channel, review, auth, sessions) while the root parser's
    // version alias still consumes the token — so the full parser EXECUTES
    // the subcommand instead of printing the version (`mcp remove` deletes
    // the server and its OAuth creds). Base printed the version for these
    // argv shapes, so the bootstrap intercept restores that — including the
    // mcp add variadic tail (probed: base printed the version and persisted
    // nothing).
    //
    // 日本語
    // 各コマンドのビルダーは `.version(false)` でバージョン機能を無効化している（mcp, hooks,
    // extensions, channel, review, auth, sessions）が、ルートパーサーの version エイリアスは
    // トークンを消費してしまう。そのためフルパーサーはバージョンを表示せず、サブコマンドを
    // 実行してしまう（`mcp remove` はサーバーとその OAuth 認証情報を削除する）。旧実装はこれらの
    // argv でバージョンを表示していたので、起動時の横取りでその挙動を復元する。mcp add の
    // 可変長末尾引数も含む（確認済み: 旧実装はバージョンを表示し、何も保存しなかった）。
    expect(resolveBootstrapRoute(['mcp', '--version'])).toBe('version');
    expect(resolveBootstrapRoute(['mcp', 'list', '--version'])).toBe('version');
    expect(resolveBootstrapRoute(['mcp', '-v'])).toBe('version');
    expect(
      resolveBootstrapRoute(['mcp', 'add', 'my-server', 'node', '--version']),
    ).toBe('version');
    // Bare top-level version tokens still win; a token sitting in a value
    // flag's value slot is skipped and demotes to the full parser
    // (base parity).
    //
    // 日本語
    // トップレベル単独のバージョントークンは引き続き優先される。値を取るフラグの値の位置にある
    // トークンは読み飛ばされ、フルパーサーへ回る（旧実装と同じ）。
    expect(resolveBootstrapRoute(['-v'])).toBe('version');
    expect(resolveBootstrapRoute(['--version'])).toBe('version');
    expect(resolveBootstrapRoute(['--model', '-v'])).toBe('default');
  });

  it('prints the version instead of persisting version-bearing mcp add argv (base parity)', () => {
    // Base printed the version and persisted NOTHING for every probed
    // version-bearing `mcp add` shape — including the variadic tail
    // (`mcp add my-server node server.js -v`), greedy-array and nargs
    // value-flag shapes, a dash token between `mcp` and `add`, and leading
    // help/version tokens. The previous add-tail exception hand-modeled the
    // builder's consumption grammar fail-open and produced corrupted
    // settings writes (`includeTools:["a","-v"]`, swallowed `-v` env
    // values); the structural close is the intercept itself.
    //
    // 日本語
    // 旧実装は、バージョントークンを含む `mcp add` の確認したすべての形でバージョンを表示し、
    // 何も保存しなかった。可変長の末尾（`mcp add my-server node server.js -v`）、貪欲な配列や
    // nargs を持つ値付きフラグの形、`mcp` と `add` の間のダッシュ付きトークン、先頭の
    // ヘルプ/バージョントークンも含む。以前の add 末尾の例外処理は、ビルダーが何を消費するかを
    // 手作業でモデル化しており、失敗時に開いてしまう（fail-open）実装で、壊れた設定を書き込んでいた
    // （`includeTools:["a","-v"]`、`-v` が環境変数の値として飲み込まれる）。構造的な解決策は
    // 横取りそのものである。
    expect(
      resolveBootstrapRoute([
        'mcp',
        'add',
        'my-server',
        'node',
        'server.js',
        '-v',
      ]),
    ).toBe('version');
    expect(
      resolveBootstrapRoute(['mcp', 'add', 'my-server', 'node', '--version']),
    ).toBe('version');
    expect(
      resolveBootstrapRoute([
        'mcp',
        'add',
        'my-server',
        'node',
        'server.js',
        '--include-tools',
        'a',
        '-v',
      ]),
    ).toBe('version');
    expect(
      resolveBootstrapRoute([
        'mcp',
        'add',
        'my-server',
        'node',
        'server.js',
        '--env',
        '-v',
      ]),
    ).toBe('version');
    expect(
      resolveBootstrapRoute([
        'mcp',
        '--debug',
        'add',
        'my-server',
        'node',
        'server.js',
        '-v',
      ]),
    ).toBe('version');
    expect(
      resolveBootstrapRoute([
        '--help',
        'mcp',
        'add',
        'my-server',
        'node',
        'server.js',
        '-v',
      ]),
    ).toBe('version');
    expect(
      resolveBootstrapRoute([
        'mcp',
        'add',
        'my-server',
        'node',
        'server.js',
        '-v',
        'help',
      ]),
    ).toBe('version');
    // Controls: only tokens AFTER `--` are positional data the mcp fast
    // path persists verbatim.
    //
    // 日本語
    // 対照群: `--` より後ろのトークンだけが位置引数データであり、mcp 高速経路はそれを
    // そのまま保存する。
    expect(
      resolveBootstrapRoute(['mcp', 'add', 'my-server', 'node', '--', '-v']),
    ).toBe('mcp');
    expect(resolveBootstrapRoute(['mcp', '--version'])).toBe('version');
    expect(resolveBootstrapRoute(['mcp', 'list', '--version'])).toBe('version');
  });

  it('restores base parity for command-prefixed version argv', () => {
    // Base printed the version for ANY exact `-v`/`--version` token. The
    // demotion to the full parser broke that destructively: `mcp remove x
    // -v` deleted the server (root version alias consumed the token, the
    // non-strict command tree executed), and option-shifted add argv
    // persisted corrupted entries. The intercept prints the version again,
    // unconditionally — no help-state modeling, no add-tail exception.
    //
    // 日本語
    // 旧実装は完全一致の `-v`/`--version` トークンがあれば、どんな argv でもバージョンを表示していた。
    // フルパーサーへ回す変更はこれを破壊的に壊した: `mcp remove x -v` がサーバーを削除し
    // （ルートの version エイリアスがトークンを消費し、厳密でないコマンドツリーが実行された）、
    // オプションでずれた add の argv は壊れたエントリを保存した。横取りは再び無条件に
    // バージョンを表示する（ヘルプ状態のモデル化も、add 末尾の例外も無い）。
    expect(resolveBootstrapRoute(['mcp', 'remove', 'my-server', '-v'])).toBe(
      'version',
    );
    expect(
      resolveBootstrapRoute(['mcp', 'remove', 'my-server', '--version']),
    ).toBe('version');
    expect(
      resolveBootstrapRoute(['extensions', 'uninstall', 'foo-ext', '-v']),
    ).toBe('version');
    expect(
      resolveBootstrapRoute(['--debug', 'mcp', 'remove', 'victim', '-v']),
    ).toBe('version');
    expect(
      resolveBootstrapRoute([
        '--safe-mode',
        'mcp',
        'remove',
        'victim',
        '--version',
      ]),
    ).toBe('version');
    // Option-shifted tokens before the two required add positionals are not
    // the variadic tail.
    // （訳）add の必須位置引数 2 つより前にある、オプションでずれたトークンは可変長の末尾ではない。
    expect(
      resolveBootstrapRoute([
        'mcp',
        'add',
        '--scope',
        'user',
        '-v',
        'name',
        'cmd',
      ]),
    ).toBe('version');
    expect(
      resolveBootstrapRoute([
        'mcp',
        'add',
        '--transport',
        'sse',
        '-v',
        'name',
        'cmd',
      ]),
    ).toBe('version');
    // Only one positional precedes the token: not the tail yet.
    // （訳）トークンの前に位置引数が 1 つしかない: まだ末尾ではない。
    expect(resolveBootstrapRoute(['mcp', 'add', 'name', '-v'])).toBe('version');
    // Two positionals precede: the variadic tail. Base STILL printed the
    // version and persisted nothing here (probed), so the intercept fires.
    // （訳）前に位置引数が 2 つある: 可変長の末尾。それでも旧実装はバージョンを表示し何も保存しなかった
    // （確認済み）ので、横取りが働く。
    expect(
      resolveBootstrapRoute([
        'mcp',
        'add',
        '--scope',
        'user',
        'my-server',
        'node',
        '-v',
      ]),
    ).toBe('version');
    expect(
      resolveBootstrapRoute([
        '--debug',
        'mcp',
        'add',
        'my-server',
        'node',
        'server.js',
        '-v',
      ]),
    ).toBe('version');
    expect(
      resolveBootstrapRoute([
        '--model',
        'gpt-4',
        'mcp',
        'add',
        'my-server',
        'node',
        '-v',
      ]),
    ).toBe('version');
    // serve argv is command-prefixed too.
    // （訳）serve の argv もコマンドで始まる形の一種である。
    expect(resolveBootstrapRoute(['serve', '--version'])).toBe('version');
    // Entrance-class regressions: the old help-state guard suppressed the
    // intercept for real `--h*` options (`--host`, 14 sites) and for help
    // tokens after/around the version token, letting the full parser
    // EXECUTE the subcommand where base printed the version (probed:
    // `mcp remove victim -v help` ran the remove handler).
    //
    // 日本語
    // 入口の種類ごとの回帰: 以前のヘルプ状態ガードは、実在する `--h*` オプション（`--host`、
    // 14 箇所）や、バージョントークンの前後にあるヘルプトークンに対して横取りを抑止しており、
    // 旧実装ならバージョンを表示したところでフルパーサーがサブコマンドを実行してしまった
    // （確認済み: `mcp remove victim -v help` が remove ハンドラーを実行した）。
    expect(
      resolveBootstrapRoute([
        'review',
        'fetch-pr',
        '12345',
        'owner/repo',
        '--out',
        'report.json',
        '--host',
        'ghe.example.com',
        '-v',
      ]),
    ).toBe('version');
    expect(
      resolveBootstrapRoute(['mcp', 'remove', 'victim', '-v', 'help']),
    ).toBe('version');
    expect(
      resolveBootstrapRoute([
        'mcp',
        'remove',
        'victim',
        '--model',
        'help',
        '-v',
      ]),
    ).toBe('version');
  });

  it('demotes unrecognized short-option clusters to the slow path', () => {
    // Documented limitation (see skipOptionValues): clusters are matched as
    // whole tokens, so -h/-v inside a cluster falls back to the full boot.
    // Output stays correct via the slow path.
    //
    // 日本語
    // 既知の制限（skipOptionValues を参照）: 短縮オプションの束（-vh など）はトークン全体として
    // 照合されるため、束の中の -h/-v はフル起動へフォールバックする。遅い経路でも出力は正しい。
    expect(resolveBootstrapRoute(['-vh'])).toBe('default');
  });

  // 【補足】'--' より後ろのフラグは位置引数データなので、バージョン/ヘルプとして解釈しない。
  it('does not treat flags after -- as bootstrap flags', () => {
    expect(resolveBootstrapRoute(['--', '--version'])).toBe('default');
    expect(resolveBootstrapRoute(['mcp', '--', '--version'])).toBe('mcp');
  });

  it('keeps out-of-grammar argv off the help fast path; exact version tokens keep base parity', () => {
    // Structural close (not per-entrance patches): yargs' flag state is
    // last-wins and order-dependent, which exact-token scanning cannot
    // model. Each shape below was witnessed misfiring a fast path at some
    // point; all of them carry tokens outside the safe grammar (`=`-forms,
    // `--no-` negations, short clusters) and must stay off the HELP fast
    // path. Without an exact version token they demote to the slow path,
    // which owns the final flag state.
    //
    // 日本語
    // 構造的な解決（入口ごとの継ぎはぎではない）: yargs のフラグ状態は後勝ちかつ順序依存であり、
    // 完全一致トークンのスキャンではモデル化できない。以下の各形は、ある時点で高速経路を誤作動させた
    // ことが確認されたもの。いずれも安全な文法の外のトークン（`=` 形式、`--no-` 否定、短縮の束）を
    // 含むため、ヘルプの高速経路に乗せてはならない。完全一致のバージョントークンが無ければ、
    // 最終的なフラグ状態を決める遅い経路へ回る。
    const misfires: readonly string[][] = [
      ['--help', '--no-help'],
      ['--version=0'],
      ['--version=no'],
      ['--help', '--help=false'],
      ['-h', '-h=false'],
      ['--v=false'],
      ['--h=false'],
    ];
    for (const argv of misfires) {
      const route = resolveBootstrapRoute(argv);
      expect(route, `argv=${JSON.stringify(argv)}`).not.toBe('help');
      expect(route, `argv=${JSON.stringify(argv)}`).not.toBe('version');
    }
    // Base parity: base printed the version for ANY argv carrying an exact
    // `-v`/`--version` token, regardless of out-of-grammar siblings
    // (`--no-version`, `--version=false`, `---help`); the command-prefixed
    // intercept restores that class instead of demoting it.
    //
    // 日本語
    // 旧実装との一致: 旧実装は、安全な文法の外のトークン（`--no-version`, `--version=false`,
    // `---help`）が並んでいても、完全一致の `-v`/`--version` を含む argv ならバージョンを表示していた。
    // コマンド付きの横取りは、この種類を遅い経路へ回す代わりにその挙動を復元する。
    expect(resolveBootstrapRoute(['-v', '--no-version'])).toBe('version');
    expect(resolveBootstrapRoute(['--version', '--no-version'])).toBe(
      'version',
    );
    expect(resolveBootstrapRoute(['-v', '--version=false'])).toBe('version');
    expect(resolveBootstrapRoute(['---help', '-v'])).toBe('version');
    expect(resolveBootstrapRoute(['-v', '---help'])).toBe('version');
    // Controls: the plain grammar stays on the fast paths.
    // （訳）対照群: 素直な文法は高速経路のまま。
    expect(resolveBootstrapRoute(['--help'])).toBe('help');
    expect(resolveBootstrapRoute(['-h'])).toBe('help');
    expect(resolveBootstrapRoute(['-v'])).toBe('version');
    expect(resolveBootstrapRoute(['--version'])).toBe('version');
    expect(resolveBootstrapRoute(['--model', 'x', '-v'])).toBe('version');
    expect(resolveBootstrapRoute(['mcp', '--version'])).toBe('version');
    expect(resolveBootstrapRoute([])).toBe('default');
  });

  it('demotes unregistered flags via the KNOWN_FAST_PATH_FLAGS gate', () => {
    // The membership check is the load-bearing rule of argvSafeForFastPath:
    // KNOWN_FAST_PATH_FLAGS stores only bare registered spellings, so it
    // also rejects `--no-` negations, `=`-form resets, short-option
    // clusters, and `---` tokens. Dropping the check flips
    // `--unknown-flag --help` onto the help fast path.
    //
    // 日本語
    // この所属チェックは argvSafeForFastPath の要となる規則である。KNOWN_FAST_PATH_FLAGS は
    // 登録済みの素の綴りだけを保持するので、`--no-` 否定、`=` 形式のリセット、短縮オプションの束、
    // `---` トークンも拒否される。このチェックを外すと `--unknown-flag --help` が
    // ヘルプの高速経路に乗ってしまう。
    expect(resolveBootstrapRoute(['--unknown-flag', '--help'])).toBe('default');
    expect(resolveBootstrapRoute(['--unknown-flag'])).toBe('default');
    expect(resolveBootstrapRoute(['--help', '--no-help'])).toBe('default');
    expect(resolveBootstrapRoute(['--version=false', '--help'])).toBe(
      'default',
    );
    expect(resolveBootstrapRoute(['-dh', '--help'])).toBe('default');
    expect(resolveBootstrapRoute(['---help'])).toBe('default');
  });
});

// 【補足】runCliEntry()（ルート判定後の実際のディスパッチ）を検証する describe。
// process.stdout/stderr.write を spy で差し替えて出力を配列に集め、process.exitCode と
// 各モック（main、MCP ハンドラーなど）の呼び出しで振る舞いを確認する。
// テストが process.env や exitCode を書き換えるため、元の値を savedEnv / savedExitCode に退避し、
// afterEach で必ず復元する（他のテストへの汚染防止）。
describe('runCliEntry', () => {
  const savedEnv = {
    CLI_VERSION: process.env['CLI_VERSION'],
    LC_ALL: process.env['LC_ALL'],
    QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN:
      process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'],
    QWEN_CODE_MANAGED_NPM_UPDATE_VERSION:
      process.env['QWEN_CODE_MANAGED_NPM_UPDATE_VERSION'],
    QWEN_CODE_MESSAGING_SOCKET: process.env['QWEN_CODE_MESSAGING_SOCKET'],
    QWEN_CODE_MESSAGING_TOKEN: process.env['QWEN_CODE_MESSAGING_TOKEN'],
  };

  let stdout: string[];
  let stderr: string[];
  let savedExitCode: string | number | null | undefined;

  // 【補足】既定では serve 高速経路は「処理しなかった（false）」を返し、CLI_VERSION は '9.9.9' に固定する
  // （バージョン表示の出力をこの値で確認するため）。
  beforeEach(() => {
    stdout = [];
    stderr = [];
    savedExitCode = process.exitCode;
    process.exitCode = undefined;
    vi.clearAllMocks();
    mocks.tryRunServeFastPath.mockResolvedValue(false);
    mocks.getCliVersion.mockResolvedValue('fallback-version');
    process.env['CLI_VERSION'] = '9.9.9';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdout.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr.push(String(chunk));
      return true;
    });
  });

  afterEach(() => {
    process.exitCode = savedExitCode;
    if (savedEnv.CLI_VERSION === undefined) {
      delete process.env['CLI_VERSION'];
    } else {
      process.env['CLI_VERSION'] = savedEnv.CLI_VERSION;
    }
    if (savedEnv.LC_ALL === undefined) {
      delete process.env['LC_ALL'];
    } else {
      process.env['LC_ALL'] = savedEnv.LC_ALL;
    }
    if (savedEnv.QWEN_CODE_MANAGED_NPM_UPDATE_VERSION === undefined) {
      delete process.env['QWEN_CODE_MANAGED_NPM_UPDATE_VERSION'];
    } else {
      process.env['QWEN_CODE_MANAGED_NPM_UPDATE_VERSION'] =
        savedEnv.QWEN_CODE_MANAGED_NPM_UPDATE_VERSION;
    }
    if (savedEnv.QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN === undefined) {
      delete process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'];
    } else {
      process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'] =
        savedEnv.QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN;
    }
    for (const name of [
      'QWEN_CODE_MESSAGING_SOCKET',
      'QWEN_CODE_MESSAGING_TOKEN',
    ] as const) {
      if (savedEnv[name] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = savedEnv[name];
      }
    }
    vi.restoreAllMocks();
  });

  // 【補足】--version は CLI 本体（main）・serve・プロファイラーを一切読み込まずに表示できることを検証する
  // （起動の高速化が高速経路の目的）。
  it('prints the version without loading the full CLI graph', async () => {
    await runCliEntry(['--version']);

    expect(stdout.join('')).toContain('9.9.9');
    expect(mocks.main).not.toHaveBeenCalled();
    expect(mocks.tryRunServeFastPath).not.toHaveBeenCalled();
    expect(mocks.initStartupProfiler).not.toHaveBeenCalled();
    expect(mocks.initCpuProfiler).not.toHaveBeenCalled();
  });

  // 【補足】内部用のワークスペース復旧ワーカー（--workspace-recovery-worker）は、継承した
  // 管理アップデート指示（QWEN_CODE_MANAGED_NPM_UPDATE_VERSION）より先に処理され、通常起動もしないこと。
  it('runs private recovery before inherited updates or normal CLI startup', async () => {
    process.env['QWEN_CODE_MANAGED_NPM_UPDATE_VERSION'] = '2.0.0';
    await runCliEntry(['--workspace-recovery-worker']);
    expect(mocks.runWorkspaceRecoveryWorker).toHaveBeenCalledOnce();
    expect(mocks.installManagedNpmUpdate).not.toHaveBeenCalled();
    expect(mocks.main).not.toHaveBeenCalled();
    expect(mocks.tryRunServeFastPath).not.toHaveBeenCalled();
  });

  // 【補足】it.each はパラメーター化テスト（JUnit の @ParameterizedTest 相当）。内部用の
  // managed-runtime-bootstrap エントリが、引数に応じた (help, upload) で呼ばれ、他の経路に進まないこと。
  it.each([
    { args: [], help: false, upload: false },
    { args: ['--help'], help: true, upload: false },
    { args: ['--workspace-file-upload'], help: false, upload: true },
  ])(
    'dispatches the private bootstrap entry $args before normal startup',
    async ({ args, help, upload }) => {
      process.env['QWEN_CODE_MANAGED_NPM_UPDATE_VERSION'] = '2.0.0';
      await runCliEntry(['managed-runtime-bootstrap', ...args]);
      expect(mocks.runManagedRuntimeBootstrap).toHaveBeenCalledWith(
        help,
        upload,
      );
      expect(mocks.installManagedNpmUpdate).not.toHaveBeenCalled();
      expect(mocks.tryRunServeFastPath).not.toHaveBeenCalled();
      expect(mocks.main).not.toHaveBeenCalled();
    },
  );

  // 【補足】`agents session-send-mcp` はデーモンがエージェント実行ごとに起動する MCP サーバーで、
  // stdout が MCP のストリームそのものになる。余計な 1 文字でもプロトコルが壊れるため、
  // stdout に何も出さず、通常起動（main）もしないことを検証する。
  it('serves session_send without normal startup or any stdout output', async () => {
    await runCliEntry([
      'agents',
      'session-send-mcp',
      '--url',
      'http://127.0.0.1:4170/sessions/s/runs/r/send',
    ]);

    expect(mocks.runSessionSendMcp).toHaveBeenCalledWith(
      'http://127.0.0.1:4170/sessions/s/runs/r/send',
    );
    expect(mocks.main).not.toHaveBeenCalled();
    expect(stdout.join('')).toBe('');
  });

  // 【補足】--url が無い場合は終了コード 1 で、使い方を stderr にだけ出す（stdout は汚さない）。
  it('refuses session-send-mcp without a URL, on stderr only', async () => {
    await runCliEntry(['agents', 'session-send-mcp']);

    expect(process.exitCode).toBe(1);
    expect(stderr.join('')).toContain('--url');
    expect(stdout.join('')).toBe('');
    expect(mocks.runSessionSendMcp).not.toHaveBeenCalled();
    expect(mocks.main).not.toHaveBeenCalled();
  });

  // 【補足】隠しコマンド managed-runtime-worker が受け付ける形は「引数なし」か
  // 「--container-boot <file>」のみ。それ以外は終了コード 1 で拒否し、ワーカーを起動しないこと。
  it.each([
    ['managed-runtime-worker', '--help'],
    ['managed-runtime-worker', '--container-boot'],
    ['managed-runtime-worker', '--container-boot', '/boot.json', 'extra'],
    ['managed-runtime-worker', '/boot.json', '--container-boot'],
  ])('rejects invalid hidden Runtime worker arguments: %j', async (...argv) => {
    await runCliEntry(argv);

    expect(process.exitCode).toBe(1);
    expect(stderr.join('')).toContain(
      'Managed Runtime worker arguments are invalid.',
    );
    expect(mocks.main).not.toHaveBeenCalled();
    expect(mocks.runManagedRuntimeAttestationWorker).not.toHaveBeenCalled();
  });

  it('passes the boot file to the container worker without starting the CLI', async () => {
    await runCliEntry([
      'managed-runtime-worker',
      '--container-boot',
      '/boot.json',
    ]);
    expect(mocks.runManagedRuntimeAttestationWorker).toHaveBeenCalledWith(
      '/boot.json',
    );
    expect(mocks.main).not.toHaveBeenCalled();
  });

  // 【補足】QWEN_CODE_MANAGED_NPM_UPDATE_VERSION が設定されていれば、CLI を起動せず npm での
  // 自己更新だけを行う。その際、環境変数は消費（削除）され、serve 専用の資格情報
  // QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN も更新処理の実行前に削除されていることを検証する。
  it('runs a managed update worker without starting the CLI', async () => {
    process.env['QWEN_CODE_MANAGED_NPM_UPDATE_VERSION'] = '2.0.0';
    process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'] = 'guard-secret';
    mocks.installManagedNpmUpdate.mockImplementationOnce(async () => {
      expect(
        process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'],
      ).toBeUndefined();
    });

    await runCliEntry([]);

    expect(mocks.installManagedNpmUpdate).toHaveBeenCalledWith('2.0.0');
    expect(process.env['QWEN_CODE_MANAGED_NPM_UPDATE_VERSION']).toBeUndefined();
    expect(mocks.main).not.toHaveBeenCalled();
  });

  it('scrubs an inherited messaging pair before the managed update spawns npm', async () => {
    // The pair names an ancestor session's inbox and authenticates to it.
    // installManagedNpmUpdate spawns npm with the full environment, so a
    // pair surviving to here reaches the installed package's lifecycle
    // scripts — third-party code able to inject into the live session.
    // This route never reaches main(), so the entry-level scrub is the
    // only thing standing between them.
    //
    // 日本語
    // この組（ソケットとトークン）は祖先セッションの受信箱を指し、そこへの認証に使える。
    // installManagedNpmUpdate は環境変数を丸ごと渡して npm を起動するので、ここまで組が残っていると
    // インストールされるパッケージのライフサイクルスクリプト（実行中セッションへ注入できる
    // 第三者コード）に届いてしまう。この経路は main() に到達しないため、エントリでの消去が
    // 両者の間にある唯一の防壁である。
    process.env['QWEN_CODE_MESSAGING_SOCKET'] = '/tmp/ancestor.sock';
    process.env['QWEN_CODE_MESSAGING_TOKEN'] = 'ancestor-token';
    process.env['QWEN_CODE_MANAGED_NPM_UPDATE_VERSION'] = '2.0.0';
    mocks.installManagedNpmUpdate.mockImplementationOnce(async () => {
      expect(process.env['QWEN_CODE_MESSAGING_SOCKET']).toBeUndefined();
      expect(process.env['QWEN_CODE_MESSAGING_TOKEN']).toBeUndefined();
    });

    await runCliEntry([]);

    expect(mocks.installManagedNpmUpdate).toHaveBeenCalledWith('2.0.0');
  });

  it('scrubs an inherited messaging pair on the fast paths that never reach main', async () => {
    // serve and mcp dispatch without main(), and both hand the full
    // environment to the children they start.
    //
    // 日本語
    // serve と mcp は main() を経由せずに処理され、どちらも起動する子プロセスへ
    // 環境変数を丸ごと渡す。
    for (const argv of [['mcp'], ['serve']]) {
      process.env['QWEN_CODE_MESSAGING_SOCKET'] = '/tmp/ancestor.sock';
      process.env['QWEN_CODE_MESSAGING_TOKEN'] = 'ancestor-token';

      await runCliEntry(argv);

      expect(process.env['QWEN_CODE_MESSAGING_SOCKET']).toBeUndefined();
      expect(process.env['QWEN_CODE_MESSAGING_TOKEN']).toBeUndefined();
    }
  });

  // 【補足】CLI_VERSION（ビルド時に埋め込まれる版数）が無い場合は getCliVersion()（package.json 等から取得）
  // にフォールバックすることを検証する。
  it('falls back to getCliVersion when CLI_VERSION is unset', async () => {
    delete process.env['CLI_VERSION'];

    await runCliEntry(['--version']);

    expect(stdout.join('')).toContain('fallback-version');
    expect(mocks.getCliVersion).toHaveBeenCalledTimes(1);
    expect(mocks.main).not.toHaveBeenCalled();
    expect(mocks.tryRunServeFastPath).not.toHaveBeenCalled();
  });

  // 【補足】トップレベルの --help を高速経路で表示した内容が、フル CLI のヘルプと同等の情報
  // （Usage、Commands、Options、Positionals、既定コマンド、主要オプション、認証種別の選択肢）を
  // 含むことを検証する。高速経路と遅い経路で出力が食い違わないことが重要。
  it('prints top-level help without loading the full CLI graph', async () => {
    await runCliEntry(['--help']);

    const helpText = stdout.join('');
    expect(helpText).toContain('Usage: qwen [options] [command]');
    expect(helpText).toContain('\nCommands:');
    expect(helpText).toContain('\nOptions:');
    // The default command and its positional are part of the contract this
    // help output is supposed to state: `--prompt`'s own deprecation notice
    // points users at the positional prompt form, so it has to be listed.
    //
    // 日本語
    // 既定コマンドとその位置引数は、このヘルプ出力が示すべき契約の一部である。`--prompt` 自身の
    // 非推奨通知が位置引数でのプロンプト指定を案内しているので、それが一覧に載っている必要がある。
    expect(helpText).toContain('\nPositionals:');
    expect(helpText).toContain('qwen [query..]');
    expect(helpText).toContain('Launch Qwen Code CLI');
    expect(helpText).toContain('[default]');
    expect(helpText).toContain('Positional prompt.');
    expect(helpText).toContain('Manage Qwen Code hooks');
    expect(helpText).toContain('Manage MCP servers');
    expect(helpText).toContain('Run Qwen Code as a local HTTP daemon');
    expect(helpText).toContain('--model');
    expect(helpText).toContain('-p, --prompt');
    expect(helpText).toContain('--safe-mode');
    expect(helpText).toContain('-s, --sandbox');
    expect(helpText).toContain('-o, --output-format');
    expect(helpText).toContain('-r, --resume');
    for (const [name] of TOP_LEVEL_HELP_OPTIONS) {
      expect(helpText).toContain(`--${name}`);
    }
    expect(helpText).toContain(
      '"openai", "openai-responses", "anthropic", "qwen-oauth", "qwen-subscription", "gemini", "vertex-ai"',
    );
    // The fast path mirrors config.ts and wraps help at the terminal width;
    // in a non-TTY (columns unset) that disables wrapping, so a description
    // longer than yargs' 80-column fallback renders on one unbroken line.
    //
    // 日本語
    // 高速経路は config.ts と同じく端末幅でヘルプを折り返す。非 TTY（columns 未設定）では折り返しが
    // 無効になるので、yargs の既定 80 桁より長い説明も 1 行のまま表示される。
    expect(helpText).toContain(
      'Maximum cumulative tool calls executed during the run (success or ' +
        'failure; `structured_output` under --json-schema is exempt).',
    );
    expect(helpText).toContain('deprecated');
    expect(mocks.main).not.toHaveBeenCalled();
    expect(mocks.tryRunServeFastPath).not.toHaveBeenCalled();
    expect(mocks.initStartupProfiler).not.toHaveBeenCalled();
    expect(mocks.initCpuProfiler).not.toHaveBeenCalled();
  });

  it('prints fast-path help in English under a German locale', async () => {
    // Without the `.locale('en')` pin yargs detects LC_ALL and renders its
    // bundled German boilerplate, reopening the fast/slow output divergence.
    //
    // 日本語
    // `.locale('en')` で固定しないと、yargs は LC_ALL を検出して同梱のドイツ語の定型文で表示し、
    // 高速経路と遅い経路の出力の食い違いが再発する。
    process.env['LC_ALL'] = 'de_DE.UTF-8';

    await runCliEntry(['--help']);

    const helpText = stdout.join('');
    expect(helpText).toContain('\nCommands:');
    expect(helpText).not.toContain('Kommandos:');
  });

  // 【補足】以下は mcp 高速経路（runMcpFastPath）の検証群:
  //   - `mcp --help` は mcp コマンドのビルダーすら実行せずに静的なヘルプを出す
  //   - サブコマンドのヘルプ表示ではハンドラーを実行しない
  //   - `mcp list` / `mcp -- list` は main() を経由せずハンドラーを実行する
  //   - グローバルフラグが先頭にある場合（--safe-mode mcp list）はフル CLI に任せる
  //   - FatalError はエントリポイント側で 1 回だけ報告されるよう、ここでは出力せずそのまま投げ直す
  //   - 未知のサブコマンド・未知のオプション・引数不足は終了コード 1 でハンドラーを実行しない
  it('routes the MCP help path without booting gemini', async () => {
    await runCliEntry(['mcp', '--help']);

    expect(stdout.join('')).toContain('Manage MCP servers');
    expect(mocks.main).not.toHaveBeenCalled();
    expect(mocks.tryRunServeFastPath).not.toHaveBeenCalled();
    expect(mocks.initStartupProfiler).not.toHaveBeenCalled();
    expect(mocks.initCpuProfiler).not.toHaveBeenCalled();
    expect(mocks.mcpBuilder).not.toHaveBeenCalled();
  });

  it('does not execute MCP subcommands when showing subcommand help', async () => {
    await runCliEntry(['mcp', 'list', '--help']);

    const helpText = stdout.join('');
    expect(helpText).toContain('List all configured MCP servers');
    expect(mocks.mcpListHandler).not.toHaveBeenCalled();
    expect(mocks.main).not.toHaveBeenCalled();
    expect(mocks.initStartupProfiler).not.toHaveBeenCalled();
    expect(mocks.initCpuProfiler).not.toHaveBeenCalled();
  });

  it('executes MCP subcommands through the fast path', async () => {
    await runCliEntry(['mcp', 'list']);

    expect(mocks.mcpListHandler).toHaveBeenCalledTimes(1);
    expect(mocks.main).not.toHaveBeenCalled();
    expect(mocks.initStartupProfiler).not.toHaveBeenCalled();
    expect(mocks.initCpuProfiler).not.toHaveBeenCalled();
  });

  it('executes MCP subcommands after -- through the fast path', async () => {
    await runCliEntry(['mcp', '--', 'list']);

    expect(mocks.mcpListHandler).toHaveBeenCalledTimes(1);
    expect(mocks.main).not.toHaveBeenCalled();
    expect(mocks.initStartupProfiler).not.toHaveBeenCalled();
    expect(mocks.initCpuProfiler).not.toHaveBeenCalled();
  });

  it('uses the full CLI when global flags precede MCP commands', async () => {
    await runCliEntry(['--safe-mode', 'mcp', 'list']);

    expect(mocks.main).toHaveBeenCalledTimes(1);
    expect(mocks.mcpListHandler).not.toHaveBeenCalled();
  });

  it('lets the entrypoint report a fatal MCP configuration failure once', async () => {
    const error = new FatalError('Repair operator settings and restart.', 52);
    mocks.mcpListHandler.mockRejectedValueOnce(error);
    const stdout = vi.spyOn(process.stdout, 'write');
    const stderr = vi.spyOn(process.stderr, 'write');
    await expect(runCliEntry(['mcp', 'list'])).rejects.toBe(error);
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
  });

  it('fails MCP fast-path validation without loading the full CLI', async () => {
    await runCliEntry(['mcp', 'doesnotexist']);

    expect(process.exitCode).toBe(1);
    expect(stderr.join('')).toContain('Unknown command: doesnotexist');
    expect(mocks.mcpListHandler).not.toHaveBeenCalled();
    expect(mocks.main).not.toHaveBeenCalled();
    expect(mocks.initStartupProfiler).not.toHaveBeenCalled();
    expect(mocks.initCpuProfiler).not.toHaveBeenCalled();
  });

  it('does not run MCP subcommands with unknown options', async () => {
    await runCliEntry(['mcp', 'list', '--unknown']);

    expect(process.exitCode).toBe(1);
    expect(stderr.join('')).toContain('Unknown argument: unknown');
    expect(mocks.mcpListHandler).not.toHaveBeenCalled();
    expect(mocks.main).not.toHaveBeenCalled();
  });

  it('reports routine MCP argument errors without loading the full CLI', async () => {
    await runCliEntry(['mcp', 'add']);

    expect(process.exitCode).toBe(1);
    expect(stderr.join('')).toContain('Not enough non-option arguments');
    expect(mocks.mcpAddHandler).not.toHaveBeenCalled();
    expect(mocks.main).not.toHaveBeenCalled();
  });

  // 【補足】以下は memory 高速経路（runMemoryFastPath）の検証群。サブコマンド無し/-h ではヘルプを
  // stdout に出して正常終了し、`memory import codex` はハンドラーを実行する。
  // `memory --json import codex` のようにオプションでずれた argv は「素のヘルプ要求」と誤認せず、
  // yargs の通常の検証エラー（Unknown command）になる。
  it('prints memory help to stdout and exits 0 when no subcommand is given', async () => {
    await runCliEntry(['memory']);

    expect(stdout.join('')).toContain('Usage: qwen memory <command>');
    expect(stdout.join('')).toContain('qwen memory import codex');
    expect(stderr.join('')).toBe('');
    expect(process.exitCode).toBeUndefined();
    expect(mocks.memoryHandler).not.toHaveBeenCalled();
    expect(mocks.memoryImportHandler).not.toHaveBeenCalled();
    expect(mocks.main).not.toHaveBeenCalled();
  });

  it('prints memory help for the -h alias without loading the full CLI', async () => {
    await runCliEntry(['memory', '-h']);

    expect(stdout.join('')).toContain('Usage: qwen memory <command>');
    expect(stderr.join('')).toBe('');
    expect(process.exitCode).toBeUndefined();
    expect(mocks.memoryHandler).not.toHaveBeenCalled();
    expect(mocks.main).not.toHaveBeenCalled();
  });

  it('executes memory subcommands through the fast path', async () => {
    await runCliEntry(['memory', 'import', 'codex']);

    expect(mocks.memoryImportHandler).toHaveBeenCalledTimes(1);
    expect(mocks.main).not.toHaveBeenCalled();
    expect(mocks.initStartupProfiler).not.toHaveBeenCalled();
    expect(mocks.initCpuProfiler).not.toHaveBeenCalled();
  });

  it('does not treat an option-shifted memory argv as a bare help request', async () => {
    await runCliEntry(['memory', '--json', 'import', 'codex']);

    expect(process.exitCode).toBe(1);
    expect(stdout.join('')).not.toContain('Usage: qwen memory <command>');
    expect(stderr.join('')).toContain('Unknown command: codex');
    expect(mocks.memoryImportHandler).not.toHaveBeenCalled();
    expect(mocks.main).not.toHaveBeenCalled();
  });

  // 【補足】resolveBootstrapRoute の「バージョントークンは横取り」規則を、runCliEntry の実際の挙動で
  // 確認する。-v を含む mcp remove / mcp add はハンドラーを実行せず（サーバー削除や壊れた設定の保存を
  // 起こさず）、バージョン 9.9.9 の表示だけで終わる。
  it('prints the version instead of executing mcp remove on version argv', async () => {
    await runCliEntry(['mcp', 'remove', 'victim', '-v']);

    expect(stdout.join('')).toContain('9.9.9');
    expect(mocks.mcpRemoveHandler).not.toHaveBeenCalled();
    expect(mocks.mcpAddHandler).not.toHaveBeenCalled();
    expect(mocks.main).not.toHaveBeenCalled();
  });

  it('prints the version for flag-prefixed mcp remove version argv', async () => {
    await runCliEntry(['--debug', 'mcp', 'remove', 'victim', '-v']);

    expect(stdout.join('')).toContain('9.9.9');
    expect(mocks.mcpRemoveHandler).not.toHaveBeenCalled();
    expect(mocks.mcpAddHandler).not.toHaveBeenCalled();
    expect(mocks.main).not.toHaveBeenCalled();
  });

  it('prints the version instead of persisting an option-shifted mcp add', async () => {
    await runCliEntry(['mcp', 'add', '--scope', 'user', '-v', 'name', 'cmd']);

    expect(stdout.join('')).toContain('9.9.9');
    expect(mocks.mcpAddHandler).not.toHaveBeenCalled();
    expect(mocks.main).not.toHaveBeenCalled();
  });

  it('prints the version instead of persisting flag-prefixed mcp add version argv', async () => {
    // Base printed the version and persisted nothing for this shape
    // (probed against the base binary with a sandboxed settings file).
    //
    // 日本語
    // 旧実装はこの形でバージョンを表示し、何も保存しなかった
    // （隔離した設定ファイルを使って旧バイナリで確認済み）。
    await runCliEntry([
      '--debug',
      'mcp',
      'add',
      'my-server',
      'node',
      'server.js',
      '-v',
    ]);

    expect(stdout.join('')).toContain('9.9.9');
    expect(mocks.mcpAddHandler).not.toHaveBeenCalled();
    expect(mocks.main).not.toHaveBeenCalled();
  });

  // 【補足】serve は高速経路（tryRunServeFastPath）を先に試し、処理できた（true）なら main() を呼ばない。
  it('keeps the serve fast path ahead of the full CLI startup', async () => {
    mocks.tryRunServeFastPath.mockResolvedValue(true);

    await runCliEntry(['serve']);

    expect(mocks.tryRunServeFastPath).toHaveBeenCalledWith(['serve']);
    expect(mocks.main).not.toHaveBeenCalled();
  });

  // 【補足】以下はバンドル用チャンク解決器（installBundledChunkResolver: esbuild で分割された
  // チャンクを読み込めるようにする仕組み）の導入タイミングの検証。serve と ACP（--acp: エディター連携
  // プロトコル）起動時だけ、処理の前に 1 回だけ導入し、それ以外（通常起動・ヘルプ・バージョン・
  // --acp=false）では導入しない。二重導入や導入漏れを防ぐ。
  it('installs the chunk resolver once before the serve fast path runs', async () => {
    mocks.tryRunServeFastPath.mockImplementationOnce(async () => {
      expect(mocks.installBundledChunkResolver).toHaveBeenCalledTimes(1);
      return true;
    });

    await runCliEntry(['serve']);

    expect(mocks.installBundledChunkResolver).toHaveBeenCalledTimes(1);
    expect(mocks.main).not.toHaveBeenCalled();
  });

  it('does not install the chunk resolver twice when serve with ACP falls through', async () => {
    await runCliEntry(['serve', '--acp']);

    expect(mocks.tryRunServeFastPath).toHaveBeenCalledTimes(1);
    expect(mocks.installBundledChunkResolver).toHaveBeenCalledTimes(1);
    expect(mocks.main).toHaveBeenCalledTimes(1);
  });

  it.each(['--acp', '--experimental-acp'])(
    'installs the chunk resolver once before the full %s startup',
    async (flag) => {
      mocks.main.mockImplementationOnce(async () => {
        expect(mocks.installBundledChunkResolver).toHaveBeenCalledTimes(1);
      });

      await runCliEntry([flag]);

      expect(mocks.installBundledChunkResolver).toHaveBeenCalledTimes(1);
      expect(mocks.main).toHaveBeenCalledTimes(1);
    },
  );

  it.each([[], ['--help'], ['--version'], ['--acp=false']])(
    'does not install the chunk resolver for %j',
    async (...argv) => {
      await runCliEntry(argv);

      expect(mocks.installBundledChunkResolver).not.toHaveBeenCalled();
    },
  );

  // 【補足】serve 高速経路が処理できなかった（false）場合はフル CLI（main）へフォールバックする。
  // 【注意: 実装との差異】テスト名は「プロファイラーを 1 回だけ初期化」だが、本体が確認しているのは
  // tryRunServeFastPath の引数と main が 1 回呼ばれることだけ（プロファイラーは cli.ts の
  // モジュール評価時に初期化されるため、ここでは観測していない）。
  it('initializes profilers once when the serve fast path falls back', async () => {
    mocks.tryRunServeFastPath.mockResolvedValue(false);

    await runCliEntry(['serve']);

    expect(mocks.tryRunServeFastPath).toHaveBeenCalledWith(['serve']);
    expect(mocks.main).toHaveBeenCalledTimes(1);
  });

  // 【補足】QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN は `qwen serve` 専用の資格情報。serve ルートでは
  // フル serve パーサー（main 経由）が取り込むまで残し、それ以外のルートでは子プロセスに漏れないよう
  // main() の前に削除することを、次の 2 テストで検証する。
  it('preserves the external Guard token for the full serve parser', async () => {
    process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'] = 'guard-secret';
    mocks.tryRunServeFastPath.mockResolvedValue(false);
    mocks.main.mockImplementationOnce(async () => {
      expect(process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN']).toBe(
        'guard-secret',
      );
    });

    await runCliEntry(['serve']);

    expect(mocks.main).toHaveBeenCalledTimes(1);
  });

  it('scrubs the external Guard token before non-serve startup', async () => {
    process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'] = 'guard-secret';
    mocks.main.mockImplementationOnce(async () => {
      expect(
        process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'],
      ).toBeUndefined();
    });

    await runCliEntry([]);

    expect(mocks.main).toHaveBeenCalledTimes(1);
  });

  // 【補足】以下 3 つは既定経路と ACP 起動プロファイラーの検証。通常起動では main() を読み込むだけで
  // ACP プロファイラーは初期化しない。--acp のときだけ、llm.js（歴史的に gemini と呼ばれる本体モジュール）
  // の import 前後に計測マーク（geminiImportStart/End）を打つ。--acp=false では計測しない。
  it('loads gemini on the default path', async () => {
    await runCliEntry([]);

    expect(mocks.main).toHaveBeenCalledTimes(1);
    expect(mocks.initializeAcpStartupProfiler).not.toHaveBeenCalled();
  });

  it('profiles the Gemini module import only on the ACP path', async () => {
    await runCliEntry(['--acp']);

    expect(mocks.initializeAcpStartupProfiler).toHaveBeenCalledTimes(1);
    expect(mocks.markAcpStartup.mock.calls).toEqual([
      ['geminiImportStart'],
      ['geminiImportEnd'],
    ]);
    expect(mocks.main).toHaveBeenCalledTimes(1);
  });

  it('does not profile when ACP is explicitly disabled', async () => {
    await runCliEntry(['--acp=false']);

    expect(mocks.initializeAcpStartupProfiler).not.toHaveBeenCalled();
    expect(mocks.markAcpStartup).not.toHaveBeenCalled();
    expect(mocks.main).toHaveBeenCalledTimes(1);
  });
});

// 【補足】stampCliEntryEnv() の検証。QWEN_CODE_CLI は、スキルなどが起動するシェルの子プロセスが
// `"${QWEN_CODE_CLI:-qwen}"` で「今動いているこのビルドの CLI」を呼ぶための環境変数。
// 未設定だと PATH 上の別インストールの qwen が呼ばれ、バージョンが食い違う。
// 規則: 既に値があれば上書きしない（空文字は未設定扱い）/ エントリファイルが無ければ設定しない /
// 実行ビットが無ければ付与を試みる。
describe('stampCliEntryEnv', () => {
  // Isolated because the CLI exports QWEN_CODE_CLI to every shell it spawns —
  // a test run started from inside a qwen session inherits it.
  //
  // 日本語
  // CLI は起動するすべてのシェルに QWEN_CODE_CLI を渡すので、qwen セッション内から
  // 開始したテスト実行はそれを継承している。そのため各テストでは値を退避・削除して隔離する。
  let originalCli: string | undefined;
  let tempDir: string;

  beforeEach(() => {
    originalCli = process.env['QWEN_CODE_CLI'];
    delete process.env['QWEN_CODE_CLI'];
    tempDir = mkdtempSync(path.join(tmpdir(), 'qwen-entry-stamp-'));
  });

  afterEach(() => {
    if (originalCli !== undefined) {
      process.env['QWEN_CODE_CLI'] = originalCli;
    } else {
      delete process.env['QWEN_CODE_CLI'];
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('stamps the built bin entry so skill shell-outs reach THIS build', () => {
    // A direct workspace launch (`node dist/index.js`) never passes through
    // scripts/cli-entry.js, so without this stamp every
    // `"${QWEN_CODE_CLI:-qwen}"` resolved a global install off PATH.
    //
    // 日本語
    // ワークスペースからの直接起動（`node dist/index.js`）は scripts/cli-entry.js を経由しないので、
    // この設定が無いと `"${QWEN_CODE_CLI:-qwen}"` はすべて PATH 上のグローバルインストールに解決されていた。
    const entry = path.join(tempDir, 'index.js');
    writeFileSync(entry, '#!/usr/bin/env node\nconsole.log("hi");\n');

    stampCliEntryEnv(entry);

    expect(process.env['QWEN_CODE_CLI']).toBe(entry);
  });

  it("never overwrites an outer launcher's stamp", () => {
    // cli-entry.js may have selected a standalone shim, and the desktop app
    // stamps its vendored bundle — both know launch details this module
    // cannot see, and both run before runCliEntryPoint in the same process.
    //
    // 日本語
    // cli-entry.js はスタンドアロンの shim を選んでいる場合があり、デスクトップアプリは同梱バンドルを
    // 設定する。どちらもこのモジュールからは見えない起動情報を知っており、同じプロセス内で
    // runCliEntryPoint より先に実行される。
    const entry = path.join(tempDir, 'index.js');
    writeFileSync(entry, '#!/usr/bin/env node\n');
    process.env['QWEN_CODE_CLI'] = '/outer/launcher/qwen';

    stampCliEntryEnv(entry);

    expect(process.env['QWEN_CODE_CLI']).toBe('/outer/launcher/qwen');
  });

  it('treats an inherited empty string as unset', () => {
    // A parent session's spawn filter writes '' for an entry its shell could
    // not exec. That verdict is about the parent's entry — this build must
    // still stamp its own.
    //
    // 日本語
    // 親セッションの起動時フィルターは、シェルが実行できなかったエントリに '' を書き込む。
    // その判定は親のエントリについてのものなので、このビルドは自分のエントリを設定しなければならない。
    const entry = path.join(tempDir, 'index.js');
    writeFileSync(entry, '#!/usr/bin/env node\n');
    process.env['QWEN_CODE_CLI'] = '';

    stampCliEntryEnv(entry);

    expect(process.env['QWEN_CODE_CLI']).toBe(entry);
  });

  it.skipIf(process.platform === 'win32')(
    'grants the execute bit tsc never emits, so the spawn filter passes the stamp',
    () => {
      // tsc writes dist/index.js as 0644 and only npm's bin-link chmods it; the
      // spawn-time filter in core blanks a shebang-bearing entry without X_OK,
      // which would turn this stamp into a no-op on every plain-build checkout.
      //
      // 日本語
      // tsc は dist/index.js を 0644 で書き出し、chmod するのは npm の bin リンクだけである。
      // core の起動時フィルターは、shebang 付きで X_OK（実行権限）の無いエントリを空にするので、
      // 単純にビルドしただけのチェックアウトではこの設定が毎回無効になってしまう。
      const entry = path.join(tempDir, 'index.js');
      writeFileSync(entry, '#!/usr/bin/env node\n', { mode: 0o644 });

      stampCliEntryEnv(entry);

      expect(process.env['QWEN_CODE_CLI']).toBe(entry);
      expect(statSync(entry).mode & 0o111).not.toBe(0);
    },
  );

  it('leaves the slot unset when the derived entry does not exist', () => {
    stampCliEntryEnv(path.join(tempDir, 'no', 'such', 'index.js'));

    expect(process.env['QWEN_CODE_CLI']).toBeUndefined();
  });

  it('derives the bin entry one level up from the compiled module', () => {
    // cli.ts emits to dist/src/cli.js and the shebang bin is dist/index.js —
    // one level up, not two. Two lands on the unbuilt packages/cli/index.js,
    // which fails the existence check and silently never stamps, and no other
    // test can catch that: the derivation is only reachable under a built
    // layout, where vitest never runs.
    //
    // 日本語
    // cli.ts は dist/src/cli.js に出力され、shebang 付きの bin は dist/index.js にある（1 階層上で、
    // 2 階層上ではない）。2 階層上だと未ビルドの packages/cli/index.js を指してしまい、存在チェックに
    // 失敗して黙って設定されなくなる。しかもこの導出はビルド済みのレイアウトでしか到達せず、
    // vitest はそこで実行されないので、他のテストでは検出できない。
    // 【補足】そのためソースコードの文字列を直接読んで検査している（ソース文字列を固定するテスト）。
    const source = readFileSync('src/cli.ts', 'utf8');
    expect(source).toContain("new URL('../index.js', import.meta.url)");
    expect(
      new URL('../index.js', 'file:///repo/packages/cli/dist/src/cli.js')
        .pathname,
    ).toBe('/repo/packages/cli/dist/index.js');
  });

  it('default derivation never throws and never stamps outside a built layout', () => {
    // Under vitest Vite rewrites new URL(…, import.meta.url) to a non-file
    // URL, and in dev runs the derived ../index.js is the unbuilt
    // packages/cli/index.js. Both must keep the bare-`qwen` fallback — a
    // failed derivation taking the CLI down would be worse than the version
    // skew this stamp exists to fix.
    //
    // 日本語
    // vitest 下では Vite が new URL(…, import.meta.url) を file: 以外の URL に書き換え、開発実行では
    // 導出される ../index.js は未ビルドの packages/cli/index.js になる。どちらの場合も素の `qwen` への
    // フォールバックを保つ必要がある。導出の失敗で CLI が落ちるのは、この設定が解決しようとしている
    // バージョンの食い違いよりも悪い。
    stampCliEntryEnv();

    expect(process.env['QWEN_CODE_CLI']).toBeUndefined();
  });
});

// 【補足】起動処理（bootstrap）のモジュール境界を、ソースファイルの文字列や実プロセス起動で検証する describe。
// 高速経路の速さは「cli.ts が静的 import で重いモジュールを読み込まないこと」に依存しており、
// 実行時のモックでは import の評価順を観測できないため、ソース文字列を直接検査している。
// 後半は npm の bin ラッパー scripts/cli-entry.js を子プロセスで実際に動かし、コンパイルキャッシュや
// 自己更新後の再起動の挙動を確かめる。
describe('bootstrap import boundaries', () => {
  it('installs the chunk resolver before importing the serve fast path', () => {
    // Runtime mocks observe the call, not module evaluation; pin the import
    // boundary too so moving installation after the import cannot pass.
    //
    // 日本語
    // 実行時のモックが観測するのは呼び出しであって、モジュールの評価ではない。import の境界も
    // 固定しておき、導入処理を import の後ろへ移動した変更がテストを通らないようにする。
    const source = readFileSync('src/cli.ts', 'utf8');
    const install = source.indexOf(
      'installBundledChunkResolver(import.meta.url)',
    );
    const fastPathImport = source.indexOf("import('./serve/fast-path.js')");

    expect(install).toBeGreaterThan(-1);
    expect(fastPathImport).toBeGreaterThan(install);
  });

  // 【補足】cli.ts が yargs・core パッケージ・llm.js・ACP プロファイラーを静的 import していないこと
  // （必要な経路でだけ動的 import() する）を検証する。静的 import すると全経路で読み込みコストが発生する。
  it('keeps fast-path-only dependencies out of static imports', () => {
    const source = readFileSync('src/cli.ts', 'utf8');

    expect(source).not.toContain("import yargs from 'yargs'");
    expect(source).not.toContain("from '@qwen-code/qwen-code-core'");
    expect(source).not.toContain("import './llm.js'");
    expect(source).not.toContain("import { main } from './llm.js'");
    expect(source).not.toContain("from './utils/acp-startup-profiler.js'");
  });

  it('keeps the shared option definitions free of runtime imports', () => {
    // cli.ts evaluates top-level-options.js in-process on every fast path,
    // so any runtime import it emits joins the bootstrap entry's static
    // closure. A value import from @qwen-code/qwen-code-core there was
    // measured at +10 MB and ~6x slower `qwen --help`/`qwen mcp`; only
    // erased `import type` statements are allowed in this module.
    //
    // 日本語
    // cli.ts はすべての高速経路で top-level-options.js を同一プロセス内で評価するので、そこが出力する
    // 実行時 import はすべて起動エントリの静的な依存閉包に加わる。そこで @qwen-code/qwen-code-core から
    // 値を import したところ、+10 MB、`qwen --help`/`qwen mcp` が約 6 倍遅くなると計測された。
    // このモジュールでは、コンパイル時に消える `import type` 文だけが許される。
    const source = readFileSync('src/config/top-level-options.ts', 'utf8');
    for (const line of source.match(/^import .*$/gm) ?? []) {
      expect(line).toMatch(/^import type /);
    }
  });

  // 【補足】起動プロファイラーと CPU プロファイラーは、runCliEntry の定義より前（モジュール評価時）に
  // 初期化されることをソース上の位置関係で検証する（起動直後から計測するため）。
  it('initializes profilers during bootstrap module evaluation', () => {
    const source = readFileSync('src/cli.ts', 'utf8');

    expect(source).toContain(
      "import { initStartupProfiler } from './utils/startupProfiler.js'",
    );
    expect(source).toContain(
      "import { initCpuProfiler } from './utils/cpuProfiler.js'",
    );
    expect(source.indexOf('initStartupProfiler();')).toBeLessThan(
      source.indexOf('export async function runCliEntry('),
    );
    expect(source.indexOf('initCpuProfiler();')).toBeLessThan(
      source.indexOf('export async function runCliEntry('),
    );
  });

  // 【補足】本番バンドル（esbuild.config.js）のエントリが cli.ts であること、および bin ラッパー
  // （scripts/cli-entry.js）が serve/mcp/memory/--help/--version を同一プロセス内で処理する
  // 高速経路を持ち、更新完了の終了コード 44 を扱うことを、ソース文字列で検証する。
  it('uses the bootstrap file as the production bundle entry', () => {
    const source = readFileSync('../../esbuild.config.js', 'utf8');

    expect(source).toContain("cli: 'packages/cli/src/cli.ts'");
    expect(source).toContain(
      "'execution-worker': 'packages/core/src/services/execution-worker-main.ts'",
    );
  });

  it('keeps bootstrap fast paths in-process in the npm bin wrapper', () => {
    const source = readFileSync('../../scripts/cli-entry.js', 'utf8');

    expect(source).toContain('function isInProcessFastPath()');
    expect(source).toContain("first === 'serve'");
    expect(source).toContain("first === 'mcp'");
    expect(source).toContain("first === 'memory'");
    expect(source).toContain("hasFlag('--help', '-h')");
    expect(source).toContain("hasFlag('--version', '-v')");
    expect(source).toContain('UPDATE_COMPLETE_EXIT_CODE = 44');
  });

  // 【補足】cli-entry.js を一時ディレクトリへコピーし、隣に「受け取った環境変数を JSON で出力するだけ」の
  // 偽 cli.js を置いて実プロセスで起動する。検証内容:
  //   1. serve では、Node.js がコンパイルキャッシュ（module.enableCompileCache）を使える環境なら
  //      QWEN_CODE_PENDING_COMPILE_CACHE を子へ渡す（使えない環境・API の無い版では何も渡さない）
  //   2. mcp list では渡さない
  //   3. ユーザーが NODE_COMPILE_CACHE を設定していればそれを尊重し、NODE_DISABLE_COMPILE_CACHE=1 なら無効のまま
  // execFileSync は子プロセスを同期実行して標準出力を返す（Java の ProcessBuilder + waitFor に近い）。
  it('publishes the daemon compile cache without overriding user policy', () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'qwen-compile-cache-'));
    const entryPath = path.join(tempDir, 'cli-entry.mjs');
    const unsupportedEntryPath = path.join(
      tempDir,
      'unsupported-cli-entry.mjs',
    );
    const probeEntryPath = path.join(tempDir, 'compile-cache-probe.mjs');
    try {
      copyFileSync('../../scripts/cli-entry.js', entryPath);
      writeFileSync(
        unsupportedEntryPath,
        readFileSync('../../scripts/cli-entry.js', 'utf8').replace(
          "const { default: module } = await import('node:module');",
          'const module = {};',
        ),
      );
      writeFileSync(
        probeEntryPath,
        [
          "import module from 'node:module';",
          'const result = module.enableCompileCache?.();',
          'process.stdout.write(JSON.stringify(Boolean(',
          '  result?.status === module.constants?.compileCacheStatus?.ENABLED &&',
          '    result?.directory,',
          ')));',
        ].join('\n'),
      );
      writeFileSync(
        path.join(tempDir, 'cli.js'),
        [
          'process.stdout.write(JSON.stringify({',
          '  cacheDir: process.env.NODE_COMPILE_CACHE,',
          '  pendingCacheDir: process.env.QWEN_CODE_PENDING_COMPILE_CACHE,',
          '}));',
        ].join('\n'),
      );
      const baseEnv = { ...process.env };
      delete baseEnv['NODE_COMPILE_CACHE'];
      delete baseEnv['NODE_DISABLE_COMPILE_CACHE'];
      const runEntry = (
        env: NodeJS.ProcessEnv,
        args: string[] = ['serve'],
        selectedEntryPath = entryPath,
      ) =>
        JSON.parse(
          execFileSync(process.execPath, [selectedEntryPath, ...args], {
            encoding: 'utf8',
            env,
          }),
        );

      const canEnableCompileCache = JSON.parse(
        execFileSync(process.execPath, [probeEntryPath], {
          encoding: 'utf8',
          env: baseEnv,
        }),
      );
      if (canEnableCompileCache) {
        expect(runEntry(baseEnv)).toEqual({
          pendingCacheDir: expect.any(String),
        });
      } else {
        expect(runEntry(baseEnv)).toEqual({});
      }
      expect(runEntry(baseEnv, ['serve'], unsupportedEntryPath)).toEqual({});
      expect(runEntry(baseEnv, ['mcp', 'list'])).toEqual({});

      const configuredCacheDir = path.join(tempDir, 'configured-cache');
      expect(
        runEntry({
          ...baseEnv,
          NODE_COMPILE_CACHE: configuredCacheDir,
        }),
      ).toEqual({ cacheDir: configuredCacheDir });

      expect(
        runEntry({
          ...baseEnv,
          NODE_DISABLE_COMPILE_CACHE: '1',
        }),
      ).toEqual({});
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // 【補足】自己更新後の再起動を実プロセスで検証する（Windows 以外）。手順:
  //   1. bin（シェルスクリプト qwen）は old/entry.mjs を起動する
  //   2. old/cli.js は「bin を new/entry.mjs を指すよう書き換え、old を削除し、終了コード 44 で終わる」
  //      ＝更新処理を模倣する
  //   3. cli-entry.js は 44 を受けて、PATH の先頭にある無関係な qwen（wrongDir の偽物）ではなく、
  //      エントリと同じインストール先に属する bin を PATH から探して再起動する（findLauncher()）。
  //      new/cli.js は元の引数（'a&b' のようなシェル特殊文字を含む）をそのまま受け取る
  //   4. 再起動時は更新チェックを 1 回スキップする（QWEN_CODE_SKIP_UPDATE_CHECK_ONCE='true'）
  it.skipIf(process.platform === 'win32')(
    'reloads the CLI through a stable shim after an update',
    () => {
      const tempDir = mkdtempSync(path.join(tmpdir(), 'qwen-cli-update-'));
      const wrongDir = mkdtempSync(path.join(tmpdir(), 'qwen-cli-wrong-'));
      const oldDir = path.join(tempDir, 'old');
      const newDir = path.join(tempDir, 'new');
      const binPath = path.join(tempDir, 'qwen');
      try {
        mkdirSync(oldDir);
        mkdirSync(newDir);
        copyFileSync(
          '../../scripts/cli-entry.js',
          path.join(oldDir, 'entry.mjs'),
        );
        copyFileSync(
          '../../scripts/cli-entry.js',
          path.join(newDir, 'entry.mjs'),
        );
        writeFileSync(
          path.join(oldDir, 'cli.js'),
          `import { chmodSync, rmSync, writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(binPath)}, ${JSON.stringify(`#!/bin/sh\nexec "${process.execPath}" "${path.join(newDir, 'entry.mjs')}" "$@"\n`)});\nchmodSync(${JSON.stringify(binPath)}, 0o755);\nrmSync(${JSON.stringify(oldDir)}, { recursive: true, force: true });\nprocess.exit(44);\n`,
        );
        writeFileSync(
          path.join(newDir, 'cli.js'),
          "process.stdout.write(`${JSON.stringify({ args: process.argv.slice(2), skip: process.env.QWEN_CODE_SKIP_UPDATE_CHECK_ONCE, hasLauncherPid: /^\\d+$/.test(process.env.QWEN_CODE_LAUNCHER_PID ?? ''), launcherPath: process.env.QWEN_CODE_LAUNCHER_PATH })}\\n`);\n",
        );
        writeFileSync(
          binPath,
          `#!/bin/sh\nexec "${process.execPath}" "${path.join(oldDir, 'entry.mjs')}" "$@"\n`,
        );
        chmodSync(binPath, 0o755);
        writeFileSync(
          path.join(wrongDir, 'qwen'),
          '#!/bin/sh\necho wrong-launcher\n',
        );
        chmodSync(path.join(wrongDir, 'qwen'), 0o755);

        const output = execFileSync(binPath, ['--prompt', 'a&b'], {
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${wrongDir}${path.delimiter}${tempDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
          },
        });

        expect(JSON.parse(output)).toEqual({
          args: ['--prompt', 'a&b'],
          skip: 'true',
          // Outside Windows the CLI runs inside the launcher process, so
          // there is no separate launcher pid to wait for.
          // （訳）Windows 以外では CLI はランチャーのプロセス内で動くので、待つべき別のランチャー pid は無い。
          hasLauncherPid: false,
        });
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
        rmSync(wrongDir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】スタンドアロン版ランチャーのパス（QWEN_CODE_LAUNCHER_PATH）はランチャーと CLI の間の
  // 内部ヒントであり、CLI（偽 cli.js）にはそのまま見えない（子プロセスに漏れない）ことを検証する。
  it('does not pass the standalone launcher hint to child processes', () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'qwen-cli-launcher-env-'));
    const entryPath = path.join(tempDir, 'entry.mjs');
    const launcherPath = path.join(tempDir, 'qwen');
    try {
      copyFileSync('../../scripts/cli-entry.js', entryPath);
      writeFileSync(
        path.join(tempDir, 'cli.js'),
        'process.stdout.write(JSON.stringify({ launcherPath: process.env.QWEN_CODE_LAUNCHER_PATH }));\n',
      );
      writeFileSync(launcherPath, '#!/bin/sh\n');
      chmodSync(launcherPath, 0o755);

      const output = execFileSync(process.execPath, [entryPath], {
        encoding: 'utf8',
        env: {
          ...process.env,
          QWEN_CODE_LAUNCHER_PATH: launcherPath,
        },
      });

      expect(JSON.parse(output)).toEqual({});
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // 【補足】以下 3 つは bin ラッパーの --version 近道の検証: 再起動用引数 QWEN_CODE_RELAUNCH_ARGS が
  // 壊れた JSON でも無視して版数を出す / CLI_VERSION があればそれを出す / 無ければ package.json の版数を出す。
  it('ignores malformed relaunch args in the npm bin wrapper', () => {
    const output = execFileSync(
      process.execPath,
      ['../../scripts/cli-entry.js', '--version'],
      {
        encoding: 'utf8',
        env: { ...process.env, QWEN_CODE_RELAUNCH_ARGS: 'not-json' },
      },
    );

    expect(output.trim()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('prints CLI_VERSION from the npm bin wrapper version shortcut', () => {
    const output = execFileSync(
      process.execPath,
      ['../../scripts/cli-entry.js', '--version'],
      {
        encoding: 'utf8',
        env: { ...process.env, CLI_VERSION: '7.7.7-test' },
      },
    );

    expect(output).toBe('7.7.7-test\n');
  });

  it('reads package.json from the npm bin wrapper version shortcut', () => {
    const expectedVersion = JSON.parse(
      readFileSync('../../package.json', 'utf8'),
    ).version;
    const env = { ...process.env };
    delete env['CLI_VERSION'];

    const output = execFileSync(
      process.execPath,
      ['../../scripts/cli-entry.js', '--version'],
      {
        encoding: 'utf8',
        env,
      },
    );

    expect(output).toBe(`${expectedVersion}\n`);
  });

  // 【補足】管理アップデート（managed update: CLI が自分で新版を
  // <QWEN_HOME>/updates/npm/<エントリパスの sha256 先頭 16 桁>/versions/<版>/ に入れ、active.json で
  // 有効版を指す仕組み）の解決と固定（pin）を、cli-entry.js を実プロセスで何度も起動して検証する。
  // 偽 cli.js は「base（同梱版）か managed-2（更新版）か」と受け取った環境変数を JSON で出力する。順に:
  //   1. active.json が無い → base。このときの pin（「base に固定」）を控える
  //   2. active.json で 2.0.0 を有効化しても、base 固定の pin を引き継いだ起動や、QWEN_HOME が空文字
  //      （明示的に設定済み扱いで .env を読まず既定の ~/.qwen を使う）の起動は base のまま
  //   3. ~/.qwen/.env の QWEN_HOME 指定が解釈できない（コロンの後に空白が無い / 値が空白のみ）場合も base
  //   4. BOM 付き・`QWEN_HOME: ~\custom\qwen` 形式なら解釈され、managed-2 が起動する
  //      （QWEN_CODE_MANAGED_NPM_UPDATE='true'、QWEN_CODE_CLI はエントリの実パス、引数はそのまま）
  //   5. active.json を 3.0.0 に変えても、managed-2 の pin を引き継いだ起動は 2.0.0 のまま
  //      （実行中セッションの子プロセスが途中で別の版に切り替わらないための固定）
  //   6. HOME 等が空なら getHomeDir() は tmpdir() にフォールバックし、そこの .qwen/updates を使う
  //   7. エントリファイルが置き換えられ ctime が変わる（再インストール等）と active.json は無効 → base
  //   8. 同梱版の package.json の版数が baseVersion と異なる場合も無効 → base
  //      （継承した QWEN_CODE_MANAGED_NPM_UPDATE='true' は起動時に削除されるので影響しない）
  // 多数の子プロセスを起動するのでタイムアウトを 60 秒に延ばしている。
  it('resolves and pins managed updates from the configured home', () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'qwen-managed-npm-'));
    const entryDir = path.join(tempDir, 'bootstrap');
    const entryPath = path.join(entryDir, 'cli-entry.mjs');
    const qwenHome = path.join(tempDir, 'custom', 'qwen');
    try {
      mkdirSync(entryDir, { recursive: true });
      copyFileSync('../../scripts/cli-entry.js', entryPath);
      const bootstrapId = createHash('sha256')
        .update(realpathSync(entryPath))
        .digest('hex')
        .slice(0, 16);
      const launcherRoot = path.join(qwenHome, 'updates', 'npm', bootstrapId);
      const packageRoot = path.join(
        launcherRoot,
        'versions',
        '2.0.0',
        'node_modules',
        '@qwen-code',
        'qwen-code',
      );
      mkdirSync(packageRoot, { recursive: true });
      writeFileSync(
        path.join(entryDir, 'cli.js'),
        "process.stdout.write(JSON.stringify({ build: 'base', pin: process.env.QWEN_CODE_MANAGED_NPM_PIN }));\n",
      );
      writeFileSync(
        path.join(entryDir, 'package.json'),
        JSON.stringify({
          name: '@qwen-code/qwen-code',
          version: '1.0.0',
        }),
      );
      writeFileSync(
        path.join(packageRoot, 'package.json'),
        JSON.stringify({
          name: '@qwen-code/qwen-code',
          version: '2.0.0',
        }),
      );
      writeFileSync(
        path.join(packageRoot, 'cli.js'),
        "process.stdout.write(JSON.stringify({ build: 'managed-2', managed: process.env.QWEN_CODE_MANAGED_NPM_UPDATE, launcher: process.env.QWEN_CODE_CLI, pin: process.env.QWEN_CODE_MANAGED_NPM_PIN, args: process.argv.slice(2) }));\n",
      );
      mkdirSync(launcherRoot, { recursive: true });
      const bootstrapStat = statSync(entryPath);

      mkdirSync(path.join(tempDir, '.qwen'), { recursive: true });
      writeFileSync(
        path.join(tempDir, '.qwen', '.env'),
        '\uFEFFQWEN_HOME: ~\\custom\\qwen\n',
      );
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: tempDir,
        USERPROFILE: tempDir,
        TMPDIR: tempDir,
        TEMP: tempDir,
        TMP: tempDir,
      };
      delete childEnv['QWEN_HOME'];
      delete childEnv['QWEN_CODE_MANAGED_NPM_PIN'];
      const baseSession = JSON.parse(
        execFileSync(process.execPath, [entryPath, '--prompt', 'hello'], {
          encoding: 'utf8',
          env: childEnv,
        }),
      ) as { build: string; pin: string };
      expect(baseSession.build).toBe('base');

      writeFileSync(
        path.join(launcherRoot, 'active.json'),
        JSON.stringify({
          version: '2.0.0',
          bootstrap: realpathSync(entryPath),
          baseVersion: '1.0.0',
          bootstrapCtimeMs: bootstrapStat.ctimeMs,
        }),
      );
      expect(
        JSON.parse(
          execFileSync(process.execPath, [entryPath, '--prompt', 'hello'], {
            encoding: 'utf8',
            env: {
              ...childEnv,
              QWEN_CODE_MANAGED_NPM_PIN: baseSession.pin,
            },
          }),
        ),
      ).toMatchObject({ build: 'base' });
      expect(
        JSON.parse(
          execFileSync(process.execPath, [entryPath, '--prompt', 'hello'], {
            encoding: 'utf8',
            env: { ...childEnv, QWEN_HOME: '' },
          }),
        ),
      ).toMatchObject({ build: 'base' });

      writeFileSync(
        path.join(tempDir, '.qwen', '.env'),
        `QWEN_HOME:${qwenHome}\n`,
      );
      expect(
        JSON.parse(
          execFileSync(process.execPath, [entryPath, '--prompt', 'hello'], {
            encoding: 'utf8',
            env: childEnv,
          }),
        ),
      ).toMatchObject({ build: 'base' });
      writeFileSync(
        path.join(tempDir, '.qwen', '.env'),
        `QWEN_HOME:   \nOTHER=${qwenHome}\n`,
      );
      expect(
        JSON.parse(
          execFileSync(process.execPath, [entryPath, '--prompt', 'hello'], {
            encoding: 'utf8',
            env: childEnv,
          }),
        ),
      ).toMatchObject({ build: 'base' });
      writeFileSync(
        path.join(tempDir, '.qwen', '.env'),
        '\uFEFFQWEN_HOME: ~\\custom\\qwen\n',
      );
      const output = execFileSync(
        process.execPath,
        [entryPath, '--prompt', 'hello'],
        {
          encoding: 'utf8',
          env: childEnv,
        },
      );

      const managedSession = JSON.parse(output) as {
        build: string;
        managed: string;
        launcher: string;
        pin: string;
        args: string[];
      };
      expect(managedSession).toMatchObject({
        build: 'managed-2',
        managed: 'true',
        launcher: realpathSync(entryPath),
        args: ['--prompt', 'hello'],
      });
      writeFileSync(
        path.join(launcherRoot, 'active.json'),
        JSON.stringify({
          version: '3.0.0',
          bootstrap: realpathSync(entryPath),
          baseVersion: '1.0.0',
          bootstrapCtimeMs: bootstrapStat.ctimeMs,
        }),
      );
      expect(
        JSON.parse(
          execFileSync(process.execPath, [entryPath, '--prompt', 'hello'], {
            encoding: 'utf8',
            env: {
              ...childEnv,
              QWEN_HOME: 'different-relative-home',
              QWEN_CODE_MANAGED_NPM_PIN: managedSession.pin,
            },
          }),
        ),
      ).toMatchObject({ build: 'managed-2' });
      writeFileSync(
        path.join(launcherRoot, 'active.json'),
        JSON.stringify({
          version: '2.0.0',
          bootstrap: realpathSync(entryPath),
          baseVersion: '1.0.0',
          bootstrapCtimeMs: bootstrapStat.ctimeMs,
        }),
      );

      const emptyHomeRoot = path.join(tempDir, 'empty-home');
      const emptyQwenHome = path.join(emptyHomeRoot, '.qwen');
      mkdirSync(emptyQwenHome, { recursive: true });
      renameSync(
        path.join(qwenHome, 'updates'),
        path.join(emptyQwenHome, 'updates'),
      );
      const emptyHomeEnv = {
        ...childEnv,
        HOME: '',
        USERPROFILE: '',
        HOMEDRIVE: '',
        HOMEPATH: '',
        TMPDIR: emptyHomeRoot,
        TEMP: emptyHomeRoot,
        TMP: emptyHomeRoot,
      };
      expect(
        JSON.parse(
          execFileSync(process.execPath, [entryPath, '--prompt', 'hello'], {
            encoding: 'utf8',
            env: emptyHomeEnv,
          }),
        ),
      ).toMatchObject({
        build: 'managed-2',
        managed: 'true',
        launcher: realpathSync(entryPath),
        args: ['--prompt', 'hello'],
      });

      const replacement = `${entryPath}.replacement`;
      copyFileSync(entryPath, replacement);
      renameSync(replacement, entryPath);
      utimesSync(entryPath, bootstrapStat.atime, bootstrapStat.mtime);
      expect(statSync(entryPath).ctimeMs).not.toBe(bootstrapStat.ctimeMs);
      expect(
        JSON.parse(
          execFileSync(process.execPath, [entryPath, '--prompt', 'hello'], {
            encoding: 'utf8',
            env: emptyHomeEnv,
          }),
        ),
      ).toMatchObject({ build: 'base' });

      writeFileSync(
        path.join(entryDir, 'package.json'),
        JSON.stringify({
          name: '@qwen-code/qwen-code',
          version: '3.0.0',
        }),
      );
      expect(
        JSON.parse(
          execFileSync(process.execPath, [entryPath, '--prompt', 'hello'], {
            encoding: 'utf8',
            env: {
              ...emptyHomeEnv,
              QWEN_CODE_MANAGED_NPM_UPDATE: 'true',
            },
          }),
        ),
      ).toMatchObject({ build: 'base' });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 60_000);

  // 【補足】CLI_VERSION も package.json も無い場合、--version 近道は諦めて cli.js 本体に処理を任せる。
  it('falls through to cli.js when wrapper package.json lookup fails', () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'qwen-cli-entry-'));
    const entryDir = path.join(tempDir, 'bin');
    try {
      mkdirSync(entryDir);
      copyFileSync(
        '../../scripts/cli-entry.js',
        path.join(entryDir, 'cli-entry.mjs'),
      );
      writeFileSync(
        path.join(entryDir, 'cli.js'),
        "process.stdout.write('fallback-cli\\n');\n",
      );
      const env = { ...process.env };
      delete env['CLI_VERSION'];

      const output = execFileSync(
        process.execPath,
        [path.join(entryDir, 'cli-entry.mjs'), '--version'],
        {
          encoding: 'utf8',
          env,
        },
      );

      expect(output).toBe('fallback-cli\n');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // 【補足】公開パッケージ作成時（scripts/prepare-package.js）、bin ラッパーは文字列で複製せず
  // cli-entry.js をコピーすること（二重管理による食い違いを防ぐ）。
  it('copies the npm bin wrapper into the package instead of duplicating it', () => {
    const source = readFileSync('../../scripts/prepare-package.js', 'utf8');

    expect(source).toContain(
      "fs.copyFileSync(path.join(__dirname, 'cli-entry.js'), cliEntryPath)",
    );
    expect(source).not.toContain('const cliEntryContent = `');
  });

  // 【補足】高速経路のヘルプが使う静的なコマンド一覧（TOP_LEVEL_COMMANDS / MCP_COMMANDS）が、
  // 実際に yargs へ登録されているコマンド（config.ts の .command(xxxCommand) と commandMetadata、
  // commands/mcp.ts の登録）と一致することを、ソースを正規表現で走査して検証する。
  // コマンドを追加したのに高速ヘルプへ載せ忘れる、といったずれを検出するため。
  it('keeps bootstrap top-level help commands aligned with config registrations', () => {
    const configSource = readFileSync('src/config/config.ts', 'utf8');
    const commandNameByIdentifier = new Map([
      ['autofixPrCommand', 'autofix-pr'],
      ['reviewCommand', 'review'],
    ]);
    const registeredIdentifiers = [
      ...configSource.matchAll(/\.command\((\w+Command)\)/g),
    ].map((match) => match[1]!);
    const bootstrapCommands = new Set(
      TOP_LEVEL_COMMANDS.map(([command]) => command.split(' ')[0]),
    );

    expect(registeredIdentifiers).toHaveLength(commandNameByIdentifier.size);
    const registeredCommands = new Set([
      ...Object.values(commandMetadata).map(
        ({ command }) => command.split(' ')[0],
      ),
      ...registeredIdentifiers.map((identifier) =>
        commandNameByIdentifier.get(identifier),
      ),
    ]);
    expect(bootstrapCommands).toEqual(registeredCommands);
  });

  it('keeps bootstrap MCP help commands aligned with MCP registrations', () => {
    const mcpSource = readFileSync('src/commands/mcp.ts', 'utf8');
    const commandNameByIdentifier = new Map([
      ['addCommand', 'add'],
      ['removeCommand', 'remove'],
      ['listCommand', 'list'],
      ['reconnectCommand', 'reconnect'],
      ['approveCommand', 'approve'],
      ['rejectCommand', 'reject'],
    ]);
    const registeredIdentifiers = [
      ...mcpSource.matchAll(/\.command\((\w+Command)\)/g),
    ].map((match) => match[1]!);
    const bootstrapCommands = new Set(
      MCP_COMMANDS.map(([command]) => command.split(' ')[0]),
    );

    expect(registeredIdentifiers).toHaveLength(commandNameByIdentifier.size);
    for (const identifier of registeredIdentifiers) {
      const commandName = commandNameByIdentifier.get(identifier);
      expect(commandName, `missing mapping for ${identifier}`).toBeDefined();
      expect(bootstrapCommands).toContain(commandName);
    }
  });
});

// 【補足】runCliEntryPoint() / handleCriticalError() のエラー処理と、Node.js 版数警告の検証。
// process.versions.node は読み取り専用なので Object.defineProperty で書き換え、元の記述子を退避・復元する。
// process.exit は本当に終了するとテストランナーごと落ちるため、「例外を投げる」実装に差し替え、
// rejects.toThrow('process.exit:<code>') で終了コードを検証する。
describe('bootstrap error handling', () => {
  const nodeVersion = Object.getOwnPropertyDescriptor(
    process.versions,
    'node',
  )!;
  const bunVersion = Object.getOwnPropertyDescriptor(process.versions, 'bun');
  const savedEnv = {
    NO_COLOR: process.env['NO_COLOR'],
  };

  let stderr: string[];

  beforeEach(() => {
    Object.defineProperty(process.versions, 'node', { value: '26.12.1' });
    delete process.versions['bun'];
    vi.stubEnv(CHECKED_NODE_VERSION_ENV, undefined);
    vi.stubEnv('QWEN_CODE_NO_RELAUNCH', undefined);
    stderr = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr.push(String(chunk));
      return true;
    });
    vi.spyOn(process, 'exit').mockImplementation(((code) => {
      throw new Error(`process.exit:${String(code)}`);
    }) as typeof process.exit);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    Object.defineProperty(process.versions, 'node', nodeVersion);
    if (bunVersion) {
      Object.defineProperty(process.versions, 'bun', bunVersion);
    } else {
      delete process.versions['bun'];
    }
    if (savedEnv.NO_COLOR === undefined) {
      delete process.env['NO_COLOR'];
    } else {
      process.env['NO_COLOR'] = savedEnv.NO_COLOR;
    }
    vi.restoreAllMocks();
  });

  // 【補足】Node.js 24.0.0〜24.22.1 と 25.0.0〜25.9.0（issue #15165 で再現した範囲）では、シェルの
  // 安全性チェック中にメモリを一時的に大量消費しうるため、stderr に 1 回だけ警告を出す。
  // 警告は run() の前に出ること、起動は継続すること、stdout を汚さないことを検証する。
  // process.on は uncaughtException ハンドラーの実登録を避けるためモックしている。
  it.each([
    '24.0.0',
    '24.9.0',
    '24.13.0',
    '24.13.1',
    '24.13.2',
    '24.15.0',
    '24.16.0',
    '24.16.1',
    '24.22.0',
    '24.22.1',
    '24.22.1+build.1',
    '25.0.0',
    '25.1.0',
    '25.8.0',
    '25.9.0',
    '25.9.0+build.1',
  ])(
    'warns on Node %s before continuing startup without changing stdout',
    async (node) => {
      Object.defineProperty(process.versions, 'node', { value: node });
      vi.spyOn(process, 'on').mockReturnValue(process);
      const stdout = vi.spyOn(process.stdout, 'write');
      const handleError = vi.fn();
      const run = vi.fn(async () => {
        expect(stderr).toHaveLength(1);
        expect(stderr[0]).toContain(`Node.js ${node}`);
        expect(stderr[0]).toContain('Upgrade to Node.js 26.12.1');
        expect(stderr[0]).toContain('will continue normally');
        expect(stderr[0]).toContain('issues/15165');
      });

      await runCliEntryPoint(run, handleError);

      expect(run).toHaveBeenCalledOnce();
      expect(handleError).not.toHaveBeenCalled();
      expect(process.exit).not.toHaveBeenCalled();
      expect(stdout).not.toHaveBeenCalled();
    },
  );

  // 【補足】範囲外の版・プレリリース版（semver ではプレリリースは範囲比較の対象外）・解析不能な版
  // では警告しない。
  it.each([
    '22.22.1',
    '22.23.4',
    '23.0.0',
    '23.11.1',
    '23.99.0',
    '24.22.2',
    '24.23.0',
    '24.99.0',
    '25.9.1',
    '25.10.0',
    '26.0.0',
    '26.12.1',
    '27.0.0',
    '24.0.0-rc.1',
    '24.13.1-nightly',
    '24.22.1-rc.1',
    '25.0.0-rc.1',
    '25.8.0-nightly',
    '25.9.0-rc.1',
    'invalid',
  ])(
    'does not warn on Node %s outside the reviewed stable ranges',
    async (node) => {
      Object.defineProperty(process.versions, 'node', { value: node });
      vi.spyOn(process, 'on').mockReturnValue(process);
      const run = vi.fn(async () => {});

      await runCliEntryPoint(run);

      expect(run).toHaveBeenCalledOnce();
      expect(stderr).toEqual([]);
      expect(process.exit).not.toHaveBeenCalled();
    },
  );

  // 【補足】Bun（別の JavaScript ランタイム）も互換のため process.versions.node を報告するが、
  // 問題は Node.js の V8 固有なので、Bun 上では警告しない。
  it.each(['24.13.1', '25.9.0'])(
    'does not apply the V8 warning to Bun reporting Node %s',
    async (node) => {
      Object.defineProperty(process.versions, 'node', { value: node });
      Object.defineProperty(process.versions, 'bun', {
        value: '1.3.0',
        configurable: true,
      });
      vi.spyOn(process, 'on').mockReturnValue(process);
      const run = vi.fn(async () => {});

      await runCliEntryPoint(run);

      expect(run).toHaveBeenCalledOnce();
      expect(stderr).toEqual([]);
    },
  );

  // 【補足】ランチャーが既に同じ版を検査済み（CHECKED_NODE_VERSION_ENV が現在の版と一致）なら警告を
  // 繰り返さない。マーカーは run() の前に削除され、後続のツール用子プロセスは自分で検査できる。
  it.each(['24.13.1', '25.9.0'])(
    'consumes the Node %s relaunch marker without repeating the warning',
    async (node) => {
      Object.defineProperty(process.versions, 'node', { value: node });
      vi.stubEnv(CHECKED_NODE_VERSION_ENV, node);
      vi.spyOn(process, 'on').mockReturnValue(process);
      const run = vi.fn(async () => {
        expect(process.env[CHECKED_NODE_VERSION_ENV]).toBeUndefined();
      });

      await runCliEntryPoint(run);

      expect(run).toHaveBeenCalledOnce();
      expect(stderr).toEqual([]);
    },
  );

  // 【補足】再起動が無効（QWEN_CODE_NO_RELAUNCH）で、検査済みマーカーが無いか別の版を指す場合は警告する
  // （マーカーは現在の版と一致するときだけ警告を抑止する）。マーカーはいずれにせよ削除される。
  it.each([
    ['24.13.1', undefined],
    ['24.13.1', '24.22.1'],
    ['25.9.0', undefined],
    ['25.9.0', '24.22.1'],
  ])(
    'warns on Node %s when relaunch is disabled and the checked version is %s',
    async (node, checkedVersion) => {
      Object.defineProperty(process.versions, 'node', { value: node });
      vi.stubEnv('QWEN_CODE_NO_RELAUNCH', 'true');
      vi.stubEnv(CHECKED_NODE_VERSION_ENV, checkedVersion);
      vi.spyOn(process, 'on').mockReturnValue(process);
      const run = vi.fn(async () => {});

      await runCliEntryPoint(run);

      expect(run).toHaveBeenCalledOnce();
      expect(stderr).toHaveLength(1);
      expect(stderr[0]).toContain('Upgrade to Node.js 26.12.1');
      expect(process.env[CHECKED_NODE_VERSION_ENV]).toBeUndefined();
      expect(process.exit).not.toHaveBeenCalled();
    },
  );

  // 【補足】handleCriticalError() のエラー種別ごとの扱い:
  //   - FatalError: メッセージを stderr に出し（NO_COLOR 未設定なら ANSI エスケープ \x1b[31m で赤字）、
  //     そのエラーが持つ終了コードで終了
  //   - AlreadyReportedError: 既に表示済みなので何も出さずに終了コードだけ反映
  //   - その他: 汎用ヘッダーとスタックを出して終了コード 1
  it('prints FatalError messages and exits with their code', async () => {
    process.env['NO_COLOR'] = '1';

    await expect(
      handleCriticalError(new FatalError('fatal boom', 42)),
    ).rejects.toThrow('process.exit:42');

    const output = stderr.join('');
    expect(output).toContain('fatal boom');
    expect(output).not.toContain('\x1b[31m');
  });

  it('prints FatalError messages in red when color is enabled', async () => {
    delete process.env['NO_COLOR'];

    await expect(
      handleCriticalError(new FatalError('fatal color', 42)),
    ).rejects.toThrow('process.exit:42');

    expect(stderr.join('')).toContain('\x1b[31mfatal color\x1b[0m');
  });

  it('exits AlreadyReportedError without printing another error', async () => {
    await expect(
      handleCriticalError(new AlreadyReportedError('already printed', 7)),
    ).rejects.toThrow('process.exit:7');

    expect(stderr.join('')).toBe('');
  });

  it('prints unexpected errors with the generic critical header', async () => {
    await expect(
      handleCriticalError(new Error('generic boom')),
    ).rejects.toThrow('process.exit:1');

    const output = stderr.join('');
    expect(output).toContain('An unexpected critical error occurred:');
    expect(output).toContain('generic boom');
  });

  // 【補足】PTY（疑似端末）の終了と読み書き・リサイズが競合したときに出る、想定内のエラー
  // （EIO、EAGAIN、終了済み PTY のリサイズ）を判別できることを検証する。
  it('recognizes expected PTY race errors', () => {
    expect(
      isExpectedPtyRaceError(
        Object.assign(new Error('read EIO'), { code: 'EIO' }),
      ),
    ).toBe(true);
    expect(isExpectedPtyRaceError(new Error('read EAGAIN'))).toBe(true);
    expect(
      isExpectedPtyRaceError(
        new Error('Cannot resize a pty that has already exited'),
      ),
    ).toBe(true);
    expect(isExpectedPtyRaceError(new Error('other failure'))).toBe(false);
  });

  // 【補足】runCliEntryPoint() が process.on('uncaughtException') にハンドラーを登録し、
  // そのハンドラーが PTY 競合エラーを受けても終了せず、何も表示しないことを検証する。
  // process.on をモックして、登録されたリスナーを捕まえて直接呼んでいる。
  it('wires uncaughtException PTY race suppression without exiting', async () => {
    let uncaughtHandler: ((error: Error) => void) | undefined;
    vi.spyOn(process, 'on').mockImplementation(((
      event: string | symbol,
      listener: (...args: unknown[]) => void,
    ) => {
      if (event === 'uncaughtException') {
        uncaughtHandler = listener as (error: Error) => void;
      }
      return process;
    }) as typeof process.on);

    await runCliEntryPoint(vi.fn(async () => {}));

    expect(uncaughtHandler).toBeDefined();
    uncaughtHandler?.(Object.assign(new Error('read EIO'), { code: 'EIO' }));
    expect(process.exit).not.toHaveBeenCalled();
    expect(stderr.join('')).toBe('');
  });

  // 【補足】run() の例外はエラーハンドラーへ渡され、ハンドラー自身が失敗した場合は元のエラーと
  // ハンドラーのエラーの両方を表示して終了コード 1 で終わる（エラーを握りつぶさない）。
  it('routes run failures through the critical error handler', async () => {
    const error = new Error('run failed');
    const run = vi.fn(async () => {
      throw error;
    });
    const handleError = vi.fn(async () => {});

    await runCliEntryPoint(run, handleError);

    expect(handleError).toHaveBeenCalledWith(error);
  });

  it('reports when the critical error handler itself fails', async () => {
    const run = vi.fn(async () => {
      throw new Error('run failed');
    });
    const handleError = vi.fn(async () => {
      throw new Error('handler failed');
    });

    await expect(runCliEntryPoint(run, handleError)).rejects.toThrow(
      'process.exit:1',
    );

    const output = stderr.join('');
    expect(output).toContain('Original error:');
    expect(output).toContain('run failed');
    expect(output).toContain('Error handler failed:');
    expect(output).toContain('handler failed');
  });

  it('wires stampCliEntryEnv into the entry point', () => {
    const source = readFileSync('src/cli.ts', 'utf8');
    const entryPoint = source.slice(
      source.indexOf('export async function runCliEntryPoint'),
    );
    expect(entryPoint).toContain('stampCliEntryEnv()');
    // "First thing in runCliEntryPoint" is the property the doc relies on: the
    // stamp must land before the CLI runs, not merely somewhere in the body —
    // a stamp moved below `await run()` would still pass a contains() check.
    //
    // 日本語
    // ドキュメントが前提としている性質は「runCliEntryPoint の最初に行う」ことである。設定は本体の
    // どこかではなく、CLI が動き出す前に行われなければならない。`await run()` より下に移動しても
    // contains() の検査だけなら通ってしまうので、位置関係も検証する。
    expect(entryPoint.indexOf('stampCliEntryEnv()')).toBeLessThan(
      entryPoint.indexOf('await run()'),
    );
  });
});

describe('shared top-level option definitions', () => {
  it('keeps every definition typed and described so yargs renders them', () => {
    // TOP_LEVEL_HELP_OPTIONS is the union both help builders consume, so one
    // pass covers every definition in the global and default-command maps.
    //
    // 日本語
    // TOP_LEVEL_HELP_OPTIONS は両方のヘルプビルダー（高速経路と config.ts）が使う和集合なので、
    // 1 回の走査でグローバル用と既定コマンド用の両マップのすべての定義を確認できる。
    // 【補足】type と description が欠けると yargs がヘルプに正しく表示できないため。
    for (const [name, config] of TOP_LEVEL_HELP_OPTIONS) {
      expect(config.type, `${name} is missing a type`).toBeDefined();
      expect(
        typeof config.description,
        `${name} is missing a description`,
      ).toBe('string');
    }
  });
});
