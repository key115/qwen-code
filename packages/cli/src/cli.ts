/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: qwen CLI の起動入口（ブートストラップ）。packages/cli/index.ts から
// runCliEntryPoint() が呼ばれ、引数（argv）を見て「重い本体（./llm.js の main）を読み込まずに済む高速経路」へ振り分ける。
// - resolveBootstrapRoute(): argv から経路（version / help / serve / mcp / memory / managed-runtime-worker /
//   session-send-mcp / default）を決める。--help/--version の判定は旧実装（base）との互換を厳密に保つ設計。
// - runCliEntry(): 経路ごとに必要なモジュールだけを動的 import（`await import(...)`）して実行する。
//   default 経路だけが ./llm.js（対話 UI・エージェント本体）を読み込む。
// - runCliEntryPoint(): QWEN_CODE_CLI の設定、Node バージョン警告、未捕捉例外ハンドラー登録、致命的エラー処理。
// 動的 import を多用するのは起動時間短縮のため（Java でいえばクラスの遅延ロード）。
// テスト: ./cli.test.ts。高速経路の詳細は ./serve/fast-path.ts、./commands/mcp.ts など。
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import semver from 'semver';
import type { ArgumentsCamelCase, Argv, Options } from 'yargs';
import { FatalError } from '@qwen-code/qwen-code-core/utils/errors.js';
import {
  DEFAULT_COMMAND,
  DEFAULT_COMMAND_DESC,
  QUERY_POSITIONAL,
  TOP_LEVEL_DEPRECATED_OPTIONS,
  TOP_LEVEL_HELP_OPTIONS,
  TOP_LEVEL_USAGE,
} from './config/top-level-options.js';
import { clearInheritedPeerMessagingEnv } from './peerMessaging/env.js';
import { normalizeServeFastPathArgv } from './utils/serve-fast-path-argv.js';
import { initStartupProfiler } from './utils/startupProfiler.js';
import { installBundledChunkResolver } from './utils/bundled-chunk-resolver.js';
import { initCpuProfiler } from './utils/cpuProfiler.js';
import { CHECKED_NODE_VERSION_ENV } from './utils/env-provenance.js';
import {
  handleUncaughtException,
  isExpectedPtyRaceError,
} from './utils/uncaught-exception-handler.js';

// Preserve the old entrypoint's profiling baseline before route-specific
// dynamic imports or command handling shift startup measurements.
//
// 日本語
// 経路ごとの動的 import やコマンド処理で起動時間の計測がずれないよう、
// 旧エントリポイントと同じ時点（モジュール読み込み直後）でプロファイラーを開始し、計測の基準をそろえる。
initStartupProfiler();
initCpuProfiler();

// 【補足】起動経路の種類を表す文字列リテラルのユニオン型（Java の enum に相当）。
type BootstrapRoute =
  | 'serve'
  | 'mcp'
  | 'memory'
  | 'managed-runtime-worker'
  | 'session-send-mcp'
  | 'help'
  | 'version'
  | 'default';

// 【補足】高速経路のトップレベルヘルプ（buildTopLevelHelpParser）に表示するサブコマンド一覧。
// 本物のパーサー（config.ts）を読み込まずにヘルプを出すため、表示用の定義だけをここに複製している。
// `as const` で各要素を読み取り専用のタプル型として固定する。
export const TOP_LEVEL_COMMANDS = [
  ['agents <command>', 'Session agents: join a coordinator as a runtime'],
  [
    'attach --session <session-id>',
    'Attach a terminal to a running daemon session',
  ],
  [
    'autofix-pr <command>',
    'Internal helpers used by the /autofix-pr skill (PR worktree setup, change snapshot and its gate probe, CI logs, guarded push, replies, re-runs, the scheduled task, status, cleanup)',
  ],
  ['auth', 'Configure authentication (removed)'],
  [
    'batch <command>',
    'Run many independent requests through the DashScope Batch API',
  ],
  ['board <command>', 'Share work with other agents through a board'],
  ['channel <command>', 'Manage messaging channels (Telegram, Discord, etc.)'],
  ['extensions <command>', 'Manage Qwen Code extensions.'],
  ['hooks', 'Manage Qwen Code hooks (use /hooks in interactive mode).'],
  ['mcp', 'Manage MCP servers'],
  ['memory', 'Preview and import external memories'],
  [
    'review <command>',
    'Run a review non-interactively (`run`), plus the internal helpers used by the /review skill (PR worktree setup, context fetch, rules loading, presubmit checks, cleanup)',
  ],
  [
    'sandbox [cmd...]',
    'Inspect the sandbox backend, or run a command inside it',
  ],
  [
    'serve',
    'Run Qwen Code as a local HTTP daemon (Stage 1 experimental: --http-bridge)',
  ],
  ['daemon <command>', 'Inspect and control local qwen serve daemons'],
  ['sessions <command>', 'Manage Qwen Code sessions'],
  ['update', 'Check for Qwen Code updates and install if available'],
] as const;

// 【補足】`qwen mcp` をサブコマンドなしで実行したときの簡易ヘルプ（printMcpHelp）用の一覧。
export const MCP_COMMANDS = [
  ['add <name> <commandOrUrl> [args...]', 'Add a server'],
  ['remove <name>', 'Remove a server'],
  ['list', 'List all configured MCP servers'],
  ['reconnect [server-name]', 'Reconnect to MCP servers'],
  ['approve [name]', 'Approve a pending MCP server'],
  ['reject [name]', 'Reject a pending MCP server'],
] as const;

function flagName(name: string): string {
  return name.length === 1 ? `-${name}` : `--${name}`;
}

function optionAliases(config: Options): string[] {
  const alias = config.alias;
  if (!alias) {
    return [];
  }
  return typeof alias === 'string' ? [alias] : [...alias];
}

function optionFlagNames(option: string, config: Options): string[] {
  return [flagName(option), ...optionAliases(config).map(flagName)];
}

// 【補足】値を 1 つ取るオプション（string/number/array 型）のフラグ表記（別名を含む）の集合。
// argv を走査するとき、これらの直後のトークンは「値」として読み飛ばす。
const VALUE_FLAGS = new Set(
  TOP_LEVEL_HELP_OPTIONS.flatMap(([option, config]) =>
    config.type === 'string' ||
    config.type === 'number' ||
    config.type === 'array'
      ? optionFlagNames(option, config)
      : [],
  ),
);
// Value-taking options registered outside TOP_LEVEL_HELP_OPTIONS: hidden options
// are inline-registered in config.ts and never appear in the help-display
// list. The scanner must still consume their values, otherwise the value
// becomes the first positional and defeats a later --help/--version fast path.
//
// 日本語
// TOP_LEVEL_HELP_OPTIONS 以外で登録される値付きオプション。非表示オプションは config.ts で直接登録され、
// ヘルプ表示用の一覧には現れない。それでも走査処理はその値を読み飛ばす必要がある。
// そうしないと値が最初の位置引数（positional）とみなされ、後ろの --help/--version の高速経路が働かなくなる。
VALUE_FLAGS.add('--sandbox-session-id');

// The exact value-taking-flag spellings the pre-PR hasFlag scan hardcoded.
// hasVersionToken must skip value slots for THIS set only: flags that only
// the derived VALUE_FLAGS knows (--worktree, --proxy, -e, --auth-type,
// --session-id, --exclude-tools, ...) were absent from the base scan, so base
// COUNTED a `-v`/`--version` sitting in their value slot and printed the
// version. Skipping those slots here would drop the intercept and hand the
// argv to the full parser (corrupted `mcp add` settings writes, swallowed
// `-e` values, exit-1 Unknown-argument on `--proxy -v mcp remove ...`).
//
// 日本語
// この PR 以前の hasFlag 走査がハードコードしていた値付きフラグの表記そのもの。
// hasVersionToken が値の位置を読み飛ばすのは「この集合だけ」でなければならない。
// 派生した VALUE_FLAGS だけが知っているフラグ（--worktree、--proxy、-e、--auth-type、--session-id、
// --exclude-tools など）は旧走査に含まれていなかったため、旧実装はその値の位置にある `-v`/`--version` も
// 数えてバージョンを表示していた。ここでその位置を読み飛ばすと割り込み（intercept）が効かなくなり、
// argv が本物のパーサーに渡ってしまう（`mcp add` の設定書き込みが壊れる、`-e` の値が飲み込まれる、
// `--proxy -v mcp remove ...` が Unknown argument で exit 1 になる、といった不具合）。
const BASE_VALUE_FLAGS = new Set([
  '--model',
  '-m',
  '--fallback-model',
  '--prompt',
  '-p',
  '--prompt-interactive',
  '-i',
  '--output-format',
  '-o',
  '--resume',
  '-r',
]);

// Every flag spelling the exact-token scanner is allowed to recognize: the
// full option/alias surface from the shared top-level definitions (same
// derivation pattern as VALUE_FLAGS) plus the help/version flags registered
// inline in the parser builder and the hidden options registered inline in
// config.ts. Anything outside this set can carry flag state the scanner
// cannot model.
//
// 日本語
// トークン完全一致の走査処理が認識してよいフラグ表記の全集合。共有のトップレベル定義から得た
// 全オプション・別名（VALUE_FLAGS と同じ導出方法）に、パーサー構築時に直接登録される help/version フラグと、
// config.ts で直接登録される非表示オプションを加えたもの。
// この集合に無いトークンは、走査処理では再現できないフラグ状態を持ちうる。
const KNOWN_FAST_PATH_FLAGS = new Set(
  TOP_LEVEL_HELP_OPTIONS.flatMap(([option, config]) =>
    optionFlagNames(option, config),
  ),
);
for (const flag of ['--help', '-h', '--version', '-v']) {
  KNOWN_FAST_PATH_FLAGS.add(flag);
}
KNOWN_FAST_PATH_FLAGS.add('--sandbox-session-id');
// Hidden boolean options registered inline in config.ts; like the sandbox
// option above they are valid top-level flags the scanner should admit
// instead of demoting (e.g. `qwen --experimental-acp --help`).
//
// 日本語
// config.ts で直接登録される非表示の真偽値オプション。上の sandbox オプションと同様に正当なトップレベルフラグなので、
// 低速経路へ格下げ（demote）せずに受け入れる（例: `qwen --experimental-acp --help`）。
KNOWN_FAST_PATH_FLAGS.add('--experimental-acp');
KNOWN_FAST_PATH_FLAGS.add('--experimental-skills');

// 【補足】オプションの値として扱えるトークンか（未定義でなく、`--` でもなく、`-` で始まらない）。
function isValueToken(arg: string | undefined): arg is string {
  return arg !== undefined && arg !== '--' && !arg.startsWith('-');
}

// Structural fast-path gate. The exact-token scanner cannot model yargs'
// last-wins, order-dependent flag state, and every prior misfire class came
// from approximating it token-by-token (`--help --no-help`, `--version=false`,
// `---help`, ...). So instead of enumerating entrance classes, close the
// grammar: the help/version fast paths fire ONLY when every argv token is
// known-safe — an exact registered flag spelling from KNOWN_FAST_PATH_FLAGS,
// a value consumed by a value-taking flag, or `--` (everything after it is
// positional data). Any other token demotes to the slow path (the full
// parser itself — direction-safe by construction, it prints exactly what it
// would have printed anyway). The set stores only bare registered spellings,
// so the membership check alone rejects `=`-form resets (`--version=false`),
// `--no-` negations (`--help --no-help`), short-option clusters (`-dh`),
// three-plus-dash tokens (`---help`), and unknown flags — every shape
// yargs-parser treats specially and the scanner cannot model. Residual
// conservatism is intentional: value-taking options still consume at most
// ONE following token, so multi-value array invocations such as
// `--extensions a b --help` also demote to the slow path, which prints the
// same top-level options plus the full parser's command/positional sections.
//
// 日本語
// 構造的な高速経路ゲート。トークン完全一致の走査処理は、yargs の「後勝ち」で順序に依存するフラグ状態を
// 再現できない。これまでの誤動作はすべて、それをトークン単位で近似しようとしたことが原因だった
// （`--help --no-help`、`--version=false`、`---help` など）。そこで入口のパターンを列挙するのではなく、
// 文法を閉じる: help/version の高速経路は、argv のすべてのトークンが安全と分かっている場合にだけ発動する。
// 安全なトークンとは、KNOWN_FAST_PATH_FLAGS にある登録済みフラグ表記そのもの、値付きフラグが消費する値、
// または `--`（以降はすべて位置引数のデータ）である。それ以外のトークンがあれば低速経路
// （本物のパーサー。構造上どちらに倒れても安全で、どのみち出力されるはずの内容をそのまま出す）へ格下げする。
// 集合には登録済みの素の表記だけが入っているので、所属判定だけで次のものを弾ける:
// `=` 形式のリセット（`--version=false`）、`--no-` 否定（`--help --no-help`）、短縮オプションの連結（`-dh`）、
// ダッシュ 3 つ以上（`---help`）、未知のフラグ。いずれも yargs-parser が特別扱いし、走査処理では再現できない形である。
// 保守的すぎる部分が残るのは意図的: 値付きオプションは直後の 1 トークンまでしか消費しないため、
// `--extensions a b --help` のような複数値の配列指定も低速経路に格下げされる。その場合も同じトップレベルの
// オプションに加え、本物のパーサーのコマンド／位置引数セクションが表示される。
function argvSafeForFastPath(argv: readonly string[]): boolean {
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === '--') {
      return true; // the rest is positional data and cannot set flags （以降は位置引数のデータで、フラグを設定できない）
    }
    if (!token.startsWith('-')) {
      return false; // a positional breaks the flag-only fast-path grammar （位置引数があると、フラグだけの高速経路の文法から外れる）
    }
    if (!KNOWN_FAST_PATH_FLAGS.has(token)) {
      return false;
    }
    i = skipOptionValues(argv, i);
  }
  return true;
}

// 【補足】argv[index] が値付きフラグなら、値として消費したトークンの位置を返す（そうでなければ index のまま）。
// 呼び出し側のループは戻り値に +1 して次へ進む。
function skipOptionValues(argv: readonly string[], index: number): number {
  const raw = argv[index]!;
  const eq = raw.indexOf('=');
  const flag = eq === -1 ? raw : raw.slice(0, eq);
  if (!VALUE_FLAGS.has(flag)) {
    return index;
  }
  // At most one token: yargs detects commands in an early pass where these
  // options are still unknown (they are declared in the default command's
  // builder), and an unknown option takes at most one value there — a
  // `--flag=value` token carries its value inside itself and consumes none.
  // Consuming greedily would swallow a command token sitting after the
  // values and misfire the top-level help fast path on it.
  //
  // 日本語
  // 消費するのは最大 1 トークン。yargs は早い段階でコマンドを検出するが、その時点ではこれらのオプションは
  // まだ未知（default コマンドの builder 内で宣言される）であり、未知のオプションはそこで最大 1 つの値しか取らない。
  // `--flag=value` 形式のトークンは値を自身の中に持つので、後続トークンを消費しない。
  // 貪欲に消費すると、値の後ろにあるコマンドトークンまで飲み込み、トップレベルヘルプの高速経路が誤発動する。
  return eq === -1 && isValueToken(argv[index + 1]) ? index + 1 : index;
}

function writeStdoutLine(line: string): void {
  process.stdout.write(line.endsWith('\n') ? line : `${line}\n`);
}

// 【補足】`--` より前に指定のフラグ（長い形式 or 短い形式）があるかを調べる。
// 値の位置にあるトークンは読み飛ばす（例: `--prompt --help` の --help はプロンプト本文なので数えない）。
function hasFlag(
  argv: readonly string[],
  long: string,
  short: string,
): boolean {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      return false;
    }
    // Base parity (mirrors hasVersionToken): the pre-PR scan skipped the
    // token after the base's hardcoded value flags unconditionally, even
    // the `--` sentinel, so `qwen --model -- --help` still routed to help.
    //
    // 日本語
    // 旧実装との互換（hasVersionToken と同じ）: 旧走査は旧実装がハードコードしていた値付きフラグの次のトークンを、
    // `--` という区切り記号であっても無条件に読み飛ばしていた。そのため `qwen --model -- --help` もヘルプに振り分けられた。
    if (BASE_VALUE_FLAGS.has(arg)) {
      i++;
      continue;
    }
    i = skipOptionValues(argv, i);
    if (arg === long || arg === short) {
      return true;
    }
  }
  return false;
}

// True when argv carries a `-v`/`--version` token before any `--`.
// Mirrors the pre-PR hasFlag scan exactly: the token
// following one of the base's hardcoded value-taking flags
// (BASE_VALUE_FLAGS) is skipped unconditionally (even when it starts with
// `-`), so a version token sitting in one of THOSE value slots is NOT
// counted — `qwen -p -v -h` and `qwen --resume -v --help` printed
// top-level help on base, not the version. The derived VALUE_FLAGS set is
// deliberately NOT used here: flags it adds were absent from the base
// scan, which counted a version token in their value slot (`qwen --proxy
// -v ...` printed the version), so this scan must count it too. Tokens
// after `--` are positional data and never count.
//
// 日本語
// argv の `--` より前に `-v`/`--version` トークンがあれば true。
// この PR 以前の hasFlag 走査を正確に再現する: 旧実装がハードコードしていた値付きフラグ（BASE_VALUE_FLAGS）の
// 次のトークンは（`-` で始まっていても）無条件に読み飛ばすので、それらの値の位置にあるバージョントークンは数えない。
// 実際、旧実装では `qwen -p -v -h` や `qwen --resume -v --help` はバージョンではなくトップレベルヘルプを表示していた。
// 派生した VALUE_FLAGS はここでは意図的に使わない: それが追加するフラグは旧走査に含まれておらず、
// 旧走査はその値の位置にあるバージョントークンを数えていた（`qwen --proxy -v ...` はバージョンを表示した）ので、
// この走査でも数える必要がある。`--` 以降のトークンは位置引数のデータであり、決して数えない。
function hasVersionToken(argv: readonly string[]): boolean {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      return false;
    }
    if (BASE_VALUE_FLAGS.has(arg)) {
      i++; // skip the value slot; the loop increment consumes the token （値の位置を飛ばす。ループの i++ でそのトークンを消費する）
      continue;
    }
    if (arg === '--version' || arg === '-v') {
      return true;
    }
  }
  return false;
}

// 【補足】トップレベルヘルプ表示専用の軽量な yargs パーサーを組み立てる。
// 本物のパーサー（config.ts）と同じ見た目のヘルプを、重いモジュールを読み込まずに出すための複製。
// 呼び出し元: printTopLevelHelp()（'help' 経路）。
async function buildTopLevelHelpParser() {
  const { default: yargs } = await import('yargs');
  const parser = yargs([])
    .locale('en')
    .scriptName('qwen')
    .usage(TOP_LEVEL_USAGE)
    .version(process.env['CLI_VERSION'] || 'unknown')
    .alias('v', 'version')
    .help()
    .alias('h', 'help')
    .strict()
    .demandCommand(0, 0);

  for (const [option, config] of TOP_LEVEL_HELP_OPTIONS) {
    parser.option(option, config);
  }
  for (const [option, message] of Object.entries(
    TOP_LEVEL_DEPRECATED_OPTIONS,
  )) {
    parser.deprecateOption(option, message);
  }

  // Registered first, mirroring the real parser, so the rendered command list
  // leads with the default command and its `query` positional. Without it the
  // fast-path help silently dropped both the `[default]` row and the whole
  // Positionals section that the full parser prints.
  //
  // 日本語
  // 本物のパーサーと同じく最初に登録し、表示されるコマンド一覧の先頭に default コマンドと
  // その `query` 位置引数が来るようにする。これが無いと、高速経路のヘルプでは本物のパーサーが表示する
  // `[default]` の行と Positionals セクション全体が黙って抜け落ちていた。
  parser.command(DEFAULT_COMMAND, DEFAULT_COMMAND_DESC, (defaultCmd) =>
    defaultCmd.positional('query', QUERY_POSITIONAL),
  );

  for (const [command, description] of TOP_LEVEL_COMMANDS) {
    parser.command(command, description);
  }

  // Mirror config.ts, which wraps the rendered help at the terminal width;
  // without it yargs falls back to 80 columns.
  //
  // 日本語
  // 表示するヘルプを端末幅で折り返す config.ts と同じ設定にする。これが無いと yargs は 80 桁で折り返す。
  parser.wrap(parser.terminalWidth());

  return parser;
}

// 【補足】`--` より前で最初に現れる位置引数（サブコマンド名やクエリ）を返す。無ければ undefined。
// 'help' 経路の判定で「サブコマンドが無いこと」を確かめるのに使う。
function firstPositionalArg(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      return undefined;
    }
    // Base parity: same unconditional BASE value-slot skip as hasFlag, so
    // a sentinel sitting in one of those slots never ends the scan early.
    //
    // 日本語
    // 旧実装との互換: hasFlag と同じく BASE の値の位置を無条件に読み飛ばすので、
    // その位置にある区切り記号（`--`）で走査が早く終わることはない。
    if (BASE_VALUE_FLAGS.has(arg)) {
      i++;
      continue;
    }
    i = skipOptionValues(argv, i);
    if (!arg.startsWith('-')) {
      return arg;
    }
  }
  return undefined;
}

// 【補足】`qwen mcp -- add ...` のように mcp 直後に置かれた `--` を取り除き、`qwen mcp add ...` と同じに扱う。
function normalizeMcpFastPathArgv(argv: readonly string[]): readonly string[] {
  if (argv[0] === 'mcp' && argv[1] === '--') {
    return [argv[0], ...argv.slice(2)];
  }
  return argv;
}

// 【補足】argv から起動経路を決める。判定の優先順位:
// 1. version: `--` より前に -v/--version があれば最優先（副作用の無い表示に倒す fail-closed 設計）。
// 2. help: 全トークンが安全な文法内で、--help/-h があり、位置引数（サブコマンド）が無い場合。
// 3. 先頭トークンによる振り分け: serve / memory / mcp / managed-runtime-worker / agents session-send-mcp。
// 4. それ以外は default（本体の llm.js を読み込む通常起動）。
// 呼び出し元: runCliEntry()。テストは ./cli.test.ts に多数のケースがある。
export function resolveBootstrapRoute(
  rawArgv: readonly string[],
): BootstrapRoute {
  const argv = normalizeServeFastPathArgv(rawArgv);

  // Base-parity version intercept (structural close). Base printed the
  // version for any `-v`/`--version` token its hasFlag scan reached, no
  // matter what else the argv carries — command-prefixed (`mcp remove
  // victim -v help`, `mcp add name cmd server.js -v`), help tokens
  // (`---help -v`, `-v help`, `--h -v`), real options with h-prefixed
  // names (`review fetch-pr … --host x -v`), option-shifted command argv
  // (`mcp --debug add … -v`). Verified by A/B probes against the base
  // binary. Printing the version is side-effect-free, while demoting to
  // the full parser EXECUTES subcommands (observed: `mcp remove victim -v
  // help` deleted the server and its OAuth creds on the full parser) — so
  // the fail-closed direction is to intercept. The scan mirrors base's
  // hasFlag exactly: it skips the value slot of the base's hardcoded
  // value-taking flags only (BASE_VALUE_FLAGS), so a version token
  // sitting in one of those slots is NOT counted (`qwen -p -v -h` and
  // `qwen --resume -v --help` printed top-level help on base, and
  // `qwen --model -v` demoted to the full parser). Flags the base scan
  // did not know (--worktree, --proxy, -e, --auth-type, ...) never
  // consumed a value slot there, so a version token in their value slot
  // WAS counted and IS intercepted here. The scan models no help state
  // (base printed the version for every other help-token sibling probed).
  // Escape surface: tokens after `--` (positional data, e.g. `mcp add
  // name cmd -- -v`, which the mcp fast path persists verbatim),
  // `=`-form tokens (`--model=-v` is one token, not an exact match), and
  // version tokens sitting in a BASE_VALUE_FLAGS value slot.
  //
  // 日本語
  // 旧実装と互換のバージョン割り込み（構造的に閉じた判定）。旧実装は、hasFlag 走査が到達した
  // `-v`/`--version` トークンがあれば、argv に他に何があってもバージョンを表示していた。例えば、
  // コマンドが前にある場合（`mcp remove victim -v help`、`mcp add name cmd server.js -v`）、
  // ヘルプ系トークンがある場合（`---help -v`、`-v help`、`--h -v`）、h で始まる名前の実在オプション
  // （`review fetch-pr … --host x -v`）、オプションでずれたコマンド argv（`mcp --debug add … -v`）など。
  // 旧バイナリとの A/B 比較で確認済み。バージョン表示には副作用がない一方、本物のパーサーへ格下げすると
  // サブコマンドが「実行」される（実例: 本物のパーサーでは `mcp remove victim -v help` がサーバーとその OAuth 認証情報を削除した）。
  // よって安全側（fail-closed）は割り込む方である。走査は旧実装の hasFlag を正確に再現する:
  // 旧実装がハードコードした値付きフラグ（BASE_VALUE_FLAGS）の値の位置だけを読み飛ばすので、その位置にある
  // バージョントークンは数えない（旧実装で `qwen -p -v -h` と `qwen --resume -v --help` はトップレベルヘルプを表示し、
  // `qwen --model -v` は本物のパーサーへ格下げされた）。旧走査が知らなかったフラグ（--worktree、--proxy、-e、
  // --auth-type など）は旧実装で値の位置を消費しなかったので、その値の位置にあるバージョントークンは数えられており、
  // ここでも割り込む。走査はヘルプの状態を一切考慮しない（旧実装は調べた他のヘルプ系トークンの組み合わせすべてでバージョンを表示した）。
  // 割り込みを逃れるもの: `--` 以降のトークン（位置引数のデータ。例えば `mcp add name cmd -- -v` は mcp 高速経路がそのまま保存する）、
  // `=` 形式のトークン（`--model=-v` は 1 トークンで完全一致しない）、BASE_VALUE_FLAGS の値の位置にあるバージョントークン。
  if (hasVersionToken(argv)) {
    return 'version';
  }

  // Structural gate: unless every token is inside the known-safe grammar,
  // the help fast path demotes to the slow path (see argvSafeForFastPath).
  //
  // 日本語
  // 構造的ゲート: すべてのトークンが安全と分かっている文法内に収まらない限り、
  // ヘルプの高速経路は低速経路へ格下げする（argvSafeForFastPath を参照）。
  const fastPathSafe = argvSafeForFastPath(argv);

  const firstPositional = firstPositionalArg(argv);
  if (
    fastPathSafe &&
    hasFlag(argv, '--help', '-h') &&
    firstPositional === undefined
  ) {
    return 'help';
  }

  const firstArg = argv[0];
  if (firstArg === 'serve') {
    return 'serve';
  }
  // Version-bearing mcp argv never reaches here: the intercept above owns
  // every exact version token before `--`, and post-`--` tokens are
  // positional data the fast path persists verbatim.
  //
  // 日本語
  // バージョン指定を含む mcp の argv はここまで来ない: 上の割り込みが `--` より前の完全一致のバージョントークンを
  // すべて処理し、`--` 以降のトークンは高速経路がそのまま保存する位置引数のデータだからである。
  if (firstArg === 'memory') return 'memory';
  if (firstArg === 'mcp') {
    return 'mcp';
  }
  if (firstArg === 'managed-runtime-worker') {
    return 'managed-runtime-worker';
  }
  // The daemon spawns `agents session-send-mcp --url <endpoint>` per agent
  // run; its stdout is an MCP stream, so it skips normal startup entirely.
  //
  // 日本語
  // デーモンはエージェントの実行ごとに `agents session-send-mcp --url <endpoint>` を起動する。
  // その標準出力は MCP の通信ストリームなので、通常の起動処理を丸ごと飛ばす。
  if (firstArg === 'agents' && argv[1] === 'session-send-mcp') {
    return 'session-send-mcp';
  }

  return 'default';
}

async function printTopLevelHelp(): Promise<void> {
  const help = await (await buildTopLevelHelpParser()).getHelp();
  writeStdoutLine(help);
}

function printMcpHelp(): void {
  const lines = [
    'Usage: qwen mcp <command>',
    '',
    'Manage MCP servers',
    '',
    'Commands:',
    ...MCP_COMMANDS.map(
      ([command, description]) => `  qwen mcp ${command}  ${description}`,
    ),
  ];
  writeStdoutLine(lines.join('\n'));
}

function printMemoryHelp(): void {
  const lines = [
    'Usage: qwen memory <command>',
    '',
    'Preview and import external memories',
    '',
    'Commands:',
    '  qwen memory import codex  Preview Codex memory; explicitly confirm selected sections to consolidate',
  ];
  writeStdoutLine(lines.join('\n'));
}

// 【補足】バージョンを表示する。CLI_VERSION（バンドル時は esbuild.config.js が値を埋め込み、
// scripts/dev.js・scripts/start.js では環境変数として設定される）があればそれを使い、
// 無ければ package.json などから求める getCliVersion() を遅延読み込みして使う。
async function printBootstrapVersion(): Promise<void> {
  if (process.env['CLI_VERSION']) {
    writeStdoutLine(process.env['CLI_VERSION']);
    return;
  }

  const { getCliVersion } = await import('./utils/version.js');
  writeStdoutLine(await getCliVersion());
}

// 【補足】`qwen mcp ...` の高速経路。サブコマンドが無ければ簡易ヘルプだけ出す。あれば yargs と
// ./commands/mcp.js だけを並列に動的 import し（Promise.all）、mcp コマンド専用のパーサーで実行する。
// exitProcess(false) で yargs に process.exit させず、エラーは fail() で stderr と exitCode に反映する。
// --help 付きなら parseYargsHelp、そうでなければ parseYargsCommand で処理する。
async function runMcpFastPath(rawArgv: readonly string[]): Promise<void> {
  const argv: readonly string[] = normalizeMcpFastPathArgv(
    normalizeServeFastPathArgv(rawArgv),
  );
  const hasSubcommand = argv.length > 1 && !argv[1]!.startsWith('-');
  if (!hasSubcommand) {
    printMcpHelp();
    return;
  }

  const [{ default: yargsInstance }, { mcpCommand }] = await Promise.all([
    import('yargs'),
    import('./commands/mcp.js'),
  ]);

  const parser = yargsInstance([])
    .scriptName('qwen')
    .command(mcpCommand)
    .version(false)
    .help()
    .alias('h', 'help')
    .strict()
    .strictCommands()
    .demandCommand(1, 'You need at least one command before continuing.')
    .fail((message: string | null, error: Error | undefined, yargs: Argv) => {
      writeStderrLine(message || error?.message || 'Unknown argument error');
      yargs.showHelp();
      process.exitCode = 1;
    })
    .exitProcess(false);

  if (hasFlag(argv.slice(2), '--help', '-h')) {
    await parseYargsHelp(parser, argv);
    return;
  }

  await parseYargsCommand(parser, argv);
}

// 【補足】`qwen memory ...` の高速経路。構造は runMcpFastPath と同じで、./commands/memory.js を使う。
async function runMemoryFastPath(rawArgv: readonly string[]): Promise<void> {
  const argv: readonly string[] = normalizeServeFastPathArgv(rawArgv);
  const hasSubcommand = argv.slice(1).some((token) => !token.startsWith('-'));
  if (!hasSubcommand) {
    printMemoryHelp();
    return;
  }

  const [{ default: yargsInstance }, { memoryCommand }] = await Promise.all([
    import('yargs'),
    import('./commands/memory.js'),
  ]);

  const parser = yargsInstance([])
    .scriptName('qwen')
    .command(memoryCommand)
    .version(false)
    .help()
    .alias('h', 'help')
    .strict()
    .strictCommands()
    .demandCommand(1, 'You need at least one command before continuing.')
    .fail((message: string | null, error: Error | undefined, yargs: Argv) => {
      writeStderrLine(message || error?.message || 'Unknown argument error');
      yargs.showHelp();
      process.exitCode = 1;
    })
    .exitProcess(false);

  if (hasFlag(argv.slice(2), '--help', '-h')) {
    await parseYargsHelp(parser, argv);
    return;
  }

  await parseYargsCommand(parser, argv);
}

// 【補足】yargs のコールバック形式の parse を Promise に包み、ヘルプ出力を stdout に書く。
async function parseYargsHelp(
  parser: Argv,
  argv: readonly string[],
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    parser.parse(
      argv,
      (error: Error | undefined, _argv: ArgumentsCamelCase, output: string) => {
        if (output) {
          writeStdoutLine(output);
        }
        if (error) {
          reject(error);
          return;
        }
        resolve();
      },
    );
  });
}

// 【補足】コマンドを実行する parse を Promise に包む。FatalError（致命的エラー）だけは reject して
// runCliEntryPoint → handleCriticalError まで伝え、それ以外のエラーは stderr に出して exitCode=1 にする。
// parse がハンドラーの Promise を返す場合に備え、Promise.resolve(...).catch(reject) で非同期例外も拾う。
async function parseYargsCommand(
  parser: Argv,
  argv: readonly string[],
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    void Promise.resolve(
      parser.parse(
        argv,
        (
          error: Error | undefined,
          _argv: ArgumentsCamelCase,
          output: string,
        ) => {
          if (error instanceof FatalError) {
            reject(error);
            return;
          }
          if (output) writeStdoutLine(output);
          if (error) {
            writeStderrLine(error.message);
            process.exitCode = 1;
          }
          resolve();
        },
      ),
    ).catch(reject);
  });
}

// 【補足】CLI のメイン振り分け処理。大まかな順序:
// 1. Managed Runtime 関連の内部用エントリ（bootstrap / bootstrap-worker / workspace-recovery-worker）を最優先で処理。
// 2. 子プロセスを起動しうるどの経路よりも前に、継承された危険な環境変数（ピアメッセージング用の資格情報）を消す。
// 3. マネージドな npm 更新の指示（環境変数）があれば、更新処理だけを実行して終わる。
// 4. resolveBootstrapRoute() で経路を決め、serve 以外ではガードトークンを環境変数から消す。
// 5. 経路ごとの高速経路を実行。serve は高速経路で処理できなければ default と同じ本体起動に落ちる。
// 6. default（と serve の残り）: ACP 起動なら計測を有効化し、Node のコンパイルキャッシュを有効にして ./llm.js の main() を呼ぶ。
export async function runCliEntry(
  rawArgv: readonly string[] = process.argv.slice(2),
): Promise<void> {
  if (
    rawArgv[0] === 'managed-runtime-bootstrap' &&
    (rawArgv.length === 1 ||
      (rawArgv.length === 2 &&
        ['--help', '--workspace-file-upload'].includes(rawArgv[1]!)))
  ) {
    const { runManagedRuntimeBootstrap } = await import(
      './serve/managed-runtime-bootstrap.js'
    );
    await runManagedRuntimeBootstrap(
      rawArgv[1] === '--help',
      rawArgv[1] === '--workspace-file-upload',
    );
    return;
  }
  if (
    rawArgv.length === 2 &&
    rawArgv[0] === 'managed-runtime-bootstrap-worker'
  ) {
    const { runManagedRuntimeBootstrapWorker } = await import(
      './serve/managed-runtime-ssh-worker.js'
    );
    await runManagedRuntimeBootstrapWorker(rawArgv[1]!);
    return;
  }
  // Bundles enter here directly; the npm wrapper dispatches before loading CLI.
  // バンドル版はここに直接入る。npm のラッパーは CLI を読み込む前に振り分ける。
  if (rawArgv.length === 1 && rawArgv[0] === '--workspace-recovery-worker') {
    const { runWorkspaceRecoveryWorker } = await import(
      './serve/workspace-recovery-worker.js'
    );
    await runWorkspaceRecoveryWorker();
    return;
  }

  // Before ANY route can start a child: an inherited messaging pair names
  // an ancestor session's inbox plus a token that authenticates to it, and
  // no route here consumes it — a session that binds its own inbox
  // re-exports its own pair from PeerMessaging.start. Leaving it in place
  // hands the capability to, among others, the npm lifecycle scripts of a
  // managed update (which spawns with the full environment), letting
  // third-party code inject into the running session. Same boundary and
  // same reason as the guard-token scrub below; that one needs a serve
  // carve-out, this one does not.
  //
  // 日本語
  // どの経路も子プロセスを起動する「前に」行う: 継承されたメッセージング用の組は、祖先セッションの受信箱（inbox）と
  // それに認証できるトークンを示しているが、ここのどの経路もそれを使わない。自分の受信箱を持つセッションは、
  // PeerMessaging.start で自分の組を改めて環境変数に出す。残したままにすると、その権限を、例えばマネージド更新の
  // npm ライフサイクルスクリプト（環境変数をすべて引き継いで起動される）に渡してしまい、第三者のコードが
  // 実行中のセッションへメッセージを注入できるようになる。下のガードトークンの消去と同じ境界・同じ理由だが、
  // あちらは serve 用の例外が必要で、こちらは不要である。
  clearInheritedPeerMessagingEnv();

  const managedUpdateVersion =
    process.env['QWEN_CODE_MANAGED_NPM_UPDATE_VERSION'];
  if (managedUpdateVersion) {
    delete process.env['QWEN_CODE_MANAGED_NPM_UPDATE_VERSION'];
    delete process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'];
    const { installManagedNpmUpdate } = await import(
      './utils/managed-npm-update.js'
    );
    await installManagedNpmUpdate(managedUpdateVersion);
    return;
  }

  const argv = normalizeServeFastPathArgv(rawArgv);
  const route = resolveBootstrapRoute(argv);
  if (route !== 'serve') {
    // This credential belongs only to `qwen serve`. Scrub it before any other
    // subcommand handler can start a child process during yargs parsing. The
    // serve route keeps it until either the fast path or full serve handler
    // has captured it into daemon-local options.
    //
    // 日本語
    // この資格情報は `qwen serve` 専用である。yargs の解析中にほかのサブコマンドのハンドラーが子プロセスを
    // 起動する前に消しておく。serve 経路では、高速経路か serve 本体のハンドラーがデーモン内部のオプションに
    // 取り込むまで保持する。
    delete process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'];
  }

  if (route === 'version') {
    await printBootstrapVersion();
    return;
  }

  if (route === 'serve') {
    installBundledChunkResolver(import.meta.url);
    const { tryRunServeFastPath } = await import('./serve/fast-path.js');
    if (await tryRunServeFastPath(argv)) {
      return;
    }
  } else if (route === 'memory') {
    await runMemoryFastPath(argv);
    return;
  } else if (route === 'mcp') {
    await runMcpFastPath(argv);
    return;
  } else if (route === 'managed-runtime-worker') {
    const containerBoot =
      argv.length === 3 && argv[1] === '--container-boot' ? argv[2] : undefined;
    if (argv.length !== 1 && !containerBoot) {
      writeStderrLine('Managed Runtime worker arguments are invalid.');
      process.exitCode = 1;
      return;
    }
    const { runManagedRuntimeAttestationWorker } = await import(
      './serve/managed-runtime-attestation-worker.js'
    );
    await runManagedRuntimeAttestationWorker(containerBoot);
    return;
  } else if (route === 'session-send-mcp') {
    // Nothing on this path may write to stdout (the MCP stream) or read
    // settings: Codex starts MCP servers with a minimal environment.
    //
    // 日本語
    // この経路では標準出力（MCP のストリーム）に何も書いてはならず、設定も読んではならない。
    // Codex は最小限の環境で MCP サーバーを起動するためである。
    const { readSessionSendMcpUrl } = await import(
      './commands/agents/session-send-mcp.js'
    );
    const url = readSessionSendMcpUrl(argv.slice(2));
    if (!url) {
      writeStderrLine('Usage: qwen agents session-send-mcp --url <endpoint>');
      process.exitCode = 1;
      return;
    }
    const { runSessionSendMcp } = await import(
      './commands/agents/session-send-mcp-server.js'
    );
    await runSessionSendMcp(url);
    return;
  } else if (route === 'help') {
    await printTopLevelHelp();
    return;
  }

  const isAcpStartup = rawArgv.some(
    (arg) => arg === '--acp' || arg === '--experimental-acp',
  );
  if (isAcpStartup && route !== 'serve') {
    installBundledChunkResolver(import.meta.url);
  }
  const acpStartupProfiler = isAcpStartup
    ? await import('./utils/acp-startup-profiler.js')
    : undefined;
  acpStartupProfiler?.initializeAcpStartupProfiler();
  acpStartupProfiler?.markAcpStartup('geminiImportStart');
  // The bin launcher only enables the cache for its in-process fast paths;
  // this route pays for compiling the whole CLI on every launch without it.
  //
  // 日本語
  // bin のランチャーは、プロセス内の高速経路でしかコンパイルキャッシュを有効にしない。
  // これが無いと、この経路では起動のたびに CLI 全体をコンパイルするコストを払うことになる。
  const { default: nodeModule } = await import('node:module');
  nodeModule.enableCompileCache?.();
  const { main } = await import('./llm.js');
  acpStartupProfiler?.markAcpStartup('geminiImportEnd');
  await main();
}

// 【補足】run() から投げられた致命的エラーの最終処理。必ず process.exit で終了する。
// - FatalError: メッセージを（NO_COLOR でなければ赤色の ANSI エスケープで）表示し、エラー固有の終了コードで終了。
// - AlreadyReportedError: 既に表示済みなので何も出さずに終了。
// - その他: スタックトレースを表示して終了コード 1。
export async function handleCriticalError(error: unknown): Promise<void> {
  const [{ FatalError }, { AlreadyReportedError }] = await Promise.all([
    import('./utils/deferred-core-runtime.js'),
    import('./utils/errors.js'),
  ]);

  if (error instanceof FatalError) {
    let errorMessage = error.message;
    if (!process.env['NO_COLOR']) {
      errorMessage = `\x1b[31m${errorMessage}\x1b[0m`;
    }
    writeStderrLine(errorMessage);
    process.exit(error.exitCode);
  }
  if (error instanceof AlreadyReportedError) {
    process.exit(error.exitCode);
  }
  writeStderrLine('An unexpected critical error occurred:');
  if (error instanceof Error) {
    writeStderrLine(error.stack ?? error.message);
  } else {
    writeStderrLine(String(error));
  }
  process.exit(1);
}

function writeStderrLine(line: string): void {
  process.stderr.write(line.endsWith('\n') ? line : `${line}\n`);
}

/**
 * The entry a subprocess should call to reach THIS build, consumed by shell
 * children as `"${QWEN_CODE_CLI:-qwen}"` (see getShellContextEnvVars in core).
 * The npm bin wrapper (scripts/cli-entry.js) stamps installed launches, but a
 * workspace launch — a direct `node dist/index.js` — never passes through
 * it (the npm `start` and `dev` scripts stamp QWEN_CODE_CLI in their own
 * launchers), so every skill shell-out resolved `qwen` off PATH: a different
 * install, silently.
 *
 * Stamps the bin entry (dist/index.js), not this module: cli.ts compiles to
 * dist/src/cli.js, which carries no shebang, and the spawn-time filter blanks
 * an entry a shell cannot exec. Skipped when the derived path does not exist
 * (dev runs execute .ts sources with no built entry; the bare-`qwen` fallback
 * is the pre-existing behavior there) and when the module was not loaded from
 * the filesystem at all — under test runners, Vite statically rewrites the
 * new URL(…, import.meta.url) expression to a non-file URL, and the stamp
 * must never take the CLI down.
 *
 * The execute bit is granted here when missing, best-effort: the stamped file
 * must be shell-execable, but tsc emits dist/index.js as 0644 and only npm's
 * bin-link ever chmods it — on a plain `npm run build` checkout the spawn
 * filter would blank the stamp and the version skew this exists to fix would
 * survive. A failed chmod keeps the old fallback: the filter writes '' and
 * subprocesses run `qwen`.
 *
 * First writer wins, unlike the wrapper's unconditional assignment: an
 * already-set value may come from an outer launcher in THIS process —
 * cli-entry.js selecting a standalone shim, or the desktop app's vendored
 * bundle — which knows launch details this module cannot see and must not be
 * overwritten. The cost is that a value inherited from a PARENT qwen session
 * also survives, since the two cases are indistinguishable here; the primary
 * skew scenario — a workspace launch from a plain terminal — has the slot
 * unset either way. Empty counts as unset: a parent session's spawn filter
 * writes '' for an entry its shell could not exec, and that verdict is about
 * the parent's entry, not this build's.
 *
 * scripts/dev.js and scripts/start.js assign QWEN_CODE_CLI unconditionally —
 * the opposite policy on purpose, not an oversight: those files ARE the outer
 * launcher (they spawn the CLI as a child and must re-point an inherited value
 * at this build), whereas this module runs in-process AFTER an outer launcher
 * may already have stamped, so it yields. The bundled `node dist/cli.js` launch
 * (the desktop error message's instruction) is not stamped either — cli.js sits
 * at the package root, so the derived ../index.js does not exist and the
 * existence check skips it, consistent with this PR's workspace-entry scope.
 *
 * 日本語
 * サブプロセスが「このビルド」に到達するために呼ぶべきエントリ。シェルの子プロセスは
 * `"${QWEN_CODE_CLI:-qwen}"` として参照する（core の getShellContextEnvVars を参照）。
 * npm の bin ラッパー（scripts/cli-entry.js）はインストール版の起動時にこれを設定するが、ワークスペースからの起動
 * （直接 `node dist/index.js`）はラッパーを通らない（npm の `start` と `dev` スクリプトはそれぞれのランチャーで
 * QWEN_CODE_CLI を設定する）。そのため、スキルからのシェル呼び出しはすべて PATH 上の `qwen`、
 * つまり別のインストールを黙って使っていた。
 *
 * このモジュールではなく bin のエントリ（dist/index.js）を設定する: cli.ts は dist/src/cli.js にコンパイルされ、
 * そこには shebang が無く、起動時のフィルターはシェルが実行できないエントリを空にしてしまうからである。
 * 導出したパスが存在しない場合（dev 実行はビルド済みのエントリが無い .ts ソースを実行する。そこでは素の `qwen` への
 * フォールバックが従来どおりの動作）と、モジュールがファイルシステムから読み込まれていない場合はスキップする。
 * テストランナー下では Vite が new URL(…, import.meta.url) 式をファイル以外の URL に静的に書き換えるが、
 * この設定処理が CLI を落とすことがあってはならない。
 *
 * 実行ビットが無ければここで付与する（ベストエフォート）。設定するファイルはシェルから実行できる必要があるが、
 * tsc は dist/index.js を 0644 で出力し、chmod するのは npm の bin リンクだけである。普通の `npm run build` の
 * チェックアウトでは起動時のフィルターが設定を空にし、これが直そうとしているバージョンのずれが残ってしまう。
 * chmod に失敗した場合は従来のフォールバックのまま: フィルターが '' を書き、サブプロセスは `qwen` を実行する。
 *
 * ラッパーの無条件の代入と異なり、最初に書いたものが勝つ: 既に設定されている値は、この「同じプロセス」の
 * 外側のランチャー（スタンドアロンのシムを選ぶ cli-entry.js や、デスクトップアプリに同梱されたバンドル）から
 * 来ている可能性があり、それらはこのモジュールからは見えない起動情報を知っているので上書きしてはならない。
 * 代償として、「親」の qwen セッションから継承した値も残る。ここでは 2 つのケースを区別できないためである。
 * ただし主なずれのシナリオ（普通の端末からのワークスペース起動）では、どちらにしても未設定である。
 * 空文字は未設定として扱う: 親セッションの起動時フィルターは、シェルが実行できないエントリに '' を書くが、
 * それは親のエントリについての判定であり、このビルドについてのものではない。
 *
 * scripts/dev.js と scripts/start.js は QWEN_CODE_CLI を無条件に代入する。これは見落としではなく、意図的に
 * 逆の方針である: それらのファイル自体が外側のランチャー（CLI を子プロセスとして起動し、継承した値をこのビルドに
 * 向け直す必要がある）であるのに対し、このモジュールは外側のランチャーが設定した「後」に同じプロセス内で動くので、
 * 譲る側になる。バンドル版の `node dist/cli.js` 起動（デスクトップのエラーメッセージで案内される方法）も設定しない:
 * cli.js はパッケージのルートにあるので、導出した ../index.js が存在せず、存在確認でスキップされる。
 * これはこの PR がワークスペースのエントリを対象範囲としていることと一致する。
 */
export function stampCliEntryEnv(entryPath?: string): void {
  if (process.env['QWEN_CODE_CLI']) {
    return;
  }
  let entry = entryPath;
  if (entry === undefined) {
    // dist/src/cli.js → dist/index.js. In dev (src/cli.ts) this lands on the
    // unbuilt packages/cli/index.js and the existence check below skips it.
    // dist/src/cli.js から dist/index.js を導く。dev（src/cli.ts）では未ビルドの packages/cli/index.js を指し、
    // 下の存在確認でスキップされる。
    const entryUrl = new URL('../index.js', import.meta.url);
    if (entryUrl.protocol !== 'file:') {
      return;
    }
    entry = fileURLToPath(entryUrl);
  }
  if (existsSync(entry)) {
    try {
      accessSync(entry, constants.X_OK);
    } catch {
      try {
        // Add exec bits to whatever mode the build/umask chose, rather than
        // setting 0o755 — a deliberately-private 0o600 checkout becomes
        // execable without also becoming world-readable.
        // 0o755 を設定するのではなく、ビルドや umask が決めたモードに実行ビットを足す。
        // 意図的に非公開（0o600）にしたチェックアウトは、他人から読める状態にはならずに実行可能になる。
        chmodSync(entry, statSync(entry).mode | 0o111);
      } catch {
        // Not chmoddable (read-only checkout): the spawn filter blanks the
        // stamp and subprocesses fall back to `qwen`, as before this stamp.
        // chmod できない（読み取り専用のチェックアウト）場合: 起動時のフィルターが設定を空にし、
        // サブプロセスはこの設定処理の導入前と同じく `qwen` にフォールバックする。
      }
    }
    process.env['QWEN_CODE_CLI'] = entry;
  }
}

// handleUncaughtException and isExpectedPtyRaceError live in
// ./utils/uncaught-exception-handler.js and are re-exported here for existing
// importers (cli.test.ts). llm.tsx must import them from that leaf module
// directly: a static import of this entry file from a module the bundle loads
// lazily makes esbuild hoist this entry into a shared chunk, which silently
// disables the bootstrap guard at the bottom.
//
// 日本語
// handleUncaughtException と isExpectedPtyRaceError の実体は ./utils/uncaught-exception-handler.js にあり、
// 既存の import 元（cli.test.ts）のためにここで再エクスポートしている。llm.tsx はそれらを末端のそのモジュールから
// 直接 import しなければならない: バンドルが遅延読み込みするモジュールからこのエントリファイルを静的に import すると、
// esbuild がこのエントリを共有チャンクへ巻き上げ（hoist）、ファイル末尾の起動ガード（isMain 判定）が黙って無効になる。
export { handleUncaughtException, isExpectedPtyRaceError };

// 【補足】プロセス全体のエントリポイント。packages/cli/index.ts から呼ばれる（isMain のときはこのファイル末尾からも）。
// run / handleError は引数で差し替え可能（テスト用の依存性注入）。
// run() で例外が起き、さらに handleError 自体も失敗した場合は、両方のエラーを表示して exit 1 する最後の砦。
export async function runCliEntryPoint(
  run: () => Promise<void> = runCliEntry,
  handleError: (error: unknown) => Promise<void> = handleCriticalError,
): Promise<void> {
  stampCliEntryEnv();

  // Consume the relaunch marker so later tool subprocesses get their own check.
  // 再起動（relaunch）の目印を消費し、後で起動されるツールのサブプロセスがそれぞれ独自に確認できるようにする。
  const checkedNodeVersion = process.env[CHECKED_NODE_VERSION_ENV];
  delete process.env[CHECKED_NODE_VERSION_ENV];
  // Bounded risk ranges based on #15165 reproductions, not every patch tested.
  // 範囲は #15165 の再現結果にもとづいて限定したもので、すべてのパッチ版を検証したわけではない。
  // 【補足】Bun で動いている場合と、親プロセスが既に同じバージョンで確認済みの場合は警告しない（重複表示の防止）。
  if (
    !process.versions['bun'] &&
    checkedNodeVersion !== process.versions.node &&
    semver.satisfies(
      process.versions.node,
      '>=24.0.0 <=24.22.1 || >=25.0.0 <=25.9.0',
    )
  ) {
    writeStderrLine(
      `Warning: Node.js ${process.versions.node} can cause high temporary memory usage during shell safety checks. ` +
        'Upgrade to Node.js 26.12.1. Qwen Code will continue normally. ' +
        'See https://github.com/QwenLM/qwen-code/issues/15165',
    );
  }

  process.on('uncaughtException', handleUncaughtException);

  try {
    await run();
  } catch (error) {
    try {
      await handleError(error);
    } catch (handlerError) {
      writeStderrLine('An unexpected critical error occurred:');
      writeStderrLine('Original error:');
      if (error instanceof Error) {
        writeStderrLine(error.stack ?? error.message);
      } else {
        writeStderrLine(String(error));
      }
      writeStderrLine('Error handler failed:');
      if (handlerError instanceof Error) {
        writeStderrLine(handlerError.stack ?? handlerError.message);
      } else {
        writeStderrLine(String(handlerError));
      }
      process.exit(1);
    }
  }
}

// 【補足】このファイルが直接実行されたか（Python の `if __name__ == "__main__"` に相当）を判定する。
// process.argv[1]（実行されたスクリプトのパス）と import.meta.url（このモジュールの URL）を比べ、
// シンボリックリンク経由の起動にも対応するため realpath 版とも比較する。
// テストなどで import されただけのときは起動しない。
let isMain = false;
if (process.argv[1] !== undefined) {
  try {
    const argvRealHref = pathToFileURL(realpathSync(process.argv[1])).href;
    const argvHref = pathToFileURL(process.argv[1]).href;
    isMain = import.meta.url === argvHref || import.meta.url === argvRealHref;
  } catch {
    isMain = import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isMain) {
  void runCliEntryPoint();
}
