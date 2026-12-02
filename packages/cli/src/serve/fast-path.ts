/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` の高速起動経路（fast path）。
// 通常の CLI は yargs による引数解析と config/settings.ts の全設定読み込みを経てから起動するが、
// serve デーモンの起動時間を短くするため、よく使うフラグだけを自前で軽量に解析し、
// fast-path-settings.ts の軽量ローダーで設定と .env を読み、run-qwen-serve.ts を直接起動する。
// - 呼び出し元: packages/cli/src/cli.ts（`await tryRunServeFastPath(argv)` が true なら完了）。
// - 未対応のフラグ・--help・不正値などは `{ kind: 'fallback' }` を返し、呼び出し元は
//   通常の yargs 経路（commands/serve.ts）にフォールバックする。
// - commands/serve.ts のフラグ定義と挙動を「鏡写し」する必要があるため、変更時は両方を揃えること。

import {
  assertExecutionSandboxSupported,
  InvalidExecutionSandboxConfigError,
} from '../config/execution-sandbox-settings.js';
import type { RunHandle } from './run-qwen-serve.js';
import { MAX_COMPACTED_REPLAY_MAX_BYTES } from '@qwen-code/acp-bridge/replayWindowLimits';
import { normalizeMaxRingBytes } from '@qwen-code/acp-bridge/eventBus';
import {
  isValidMemoryBudgetMb,
  memoryBudgetRangeError,
} from '@qwen-code/acp-bridge/daemonMemoryBudget';
import { normalizeServeFastPathArgv } from '../utils/serve-fast-path-argv.js';
import type { ServeFastPathSettings } from './fast-path-settings.js';
import { RUNTIME_STARTUP_CANCELLED_MESSAGE } from './runtime-startup-errors.js';
import type { ServeOptions } from './types.js';
import { getHeadlessYoloSafetyWarning } from '../utils/headlessSafetyWarnings.js';

type McpBudgetMode = NonNullable<ServeOptions['mcpBudgetMode']>;

// 【補足】解析結果は判別可能なユニオン型（discriminated union）。`kind` の値で
// 'serve'（高速経路で起動できる）か 'fallback'（通常経路に任せる）かを区別する。
// Java の sealed interface + record に近い使い方で、`if (parsed.kind === 'fallback')` の後は
// TypeScript が自動的に ParsedServeFastPath 型として扱う（型の絞り込み / narrowing）。
interface ParsedServeFastPath {
  kind: 'serve';
  open: boolean;
  openWithAuth: boolean;
  httpBridge: boolean;
  options: ServeOptions;
}

interface FallbackFastPath {
  kind: 'fallback';
}

export type ServeFastPathParseResult = ParsedServeFastPath | FallbackFastPath;

// 【補足】ヘルプ/バージョン表示は yargs に任せるため、これらがあれば常にフォールバックする。
// MCP_BUDGET_WARN_FRACTION は MCP クライアント予算の 75% で警告を出すしきい値（表示用）。
const HELP_AND_VERSION_FLAGS = new Set(['--help', '-h', '--version', '-v']);
const MCP_BUDGET_WARN_FRACTION = 0.75;

// 【補足】数値オプションの対応表（ServeOptions のキー → CLI フラグ名）。下の invertOptionMap で
// 「フラグ名 → キー」に反転して解析に使う。'mcp-client-budget' は ServeOptions に直接入れず
// 後で mcpBudgetMode と合わせて処理するため、特別なキーとして扱う。
const NUMBER_OPTIONS = new Map<
  keyof ServeOptions | 'mcp-client-budget',
  string
>([
  ['port', 'port'],
  ['maxSessions', 'max-sessions'],
  ['maxTotalSessions', 'max-total-sessions'],
  ['maxPendingPromptsPerSession', 'max-pending-prompts-per-session'],
  ['maxConnections', 'max-connections'],
  ['maxSseConnections', 'max-sse-connections'],
  ['eventRingSize', 'event-ring-size'],
  ['eventRingMaxBytes', 'event-ring-max-bytes'],
  ['compactedReplayMaxBytes', 'compacted-replay-max-bytes'],
  ['maxJournalEvents', 'max-journal-events'],
  ['maxJournalBytes', 'max-journal-bytes'],
  ['mcp-client-budget', 'mcp-client-budget'],
  ['memoryBudgetMb', 'memory-budget-mb'],
  ['promptDeadlineMs', 'prompt-deadline-ms'],
  ['writerIdleTimeoutMs', 'writer-idle-timeout-ms'],
  ['channelIdleTimeoutMs', 'channel-idle-timeout-ms'],
  ['initializeTimeoutMs', 'initialize-timeout-ms'],
  ['sessionRestoreTimeoutMs', 'session-restore-timeout-ms'],
  ['sessionReapIntervalMs', 'session-reap-interval-ms'],
  ['sessionIdleTimeoutMs', 'session-idle-timeout-ms'],
  ['sessionPromptSettledCloseGraceMs', 'session-prompt-settled-close-grace-ms'],
  ['permissionResponseTimeoutMs', 'permission-response-timeout-ms'],
  ['rateLimitPrompt', 'rate-limit-prompt'],
  ['rateLimitMutation', 'rate-limit-mutation'],
  ['rateLimitRead', 'rate-limit-read'],
  ['rateLimitWindowMs', 'rate-limit-window-ms'],
]);

const NUMBER_OPTION_BY_FLAG = invertOptionMap(NUMBER_OPTIONS);

const STRING_OPTION_BY_FLAG = new Map<string, keyof ServeOptions>([
  ['hostname', 'hostname'],
  ['token', 'token'],
  ['workspace', 'workspace'],
  ['conversations-dir', 'conversationsDir'],
  ['memory-project-scope', 'memoryProjectScope'],
  ['tls-cert', 'tlsCert'],
  ['tls-key', 'tlsKey'],
]);

// 【補足】真偽値フラグ（`--flag` / `--no-flag` / `--flag=true|false`）。'open'、'open-with-auth'、
// 'http-bridge' は ServeOptions ではなく解析結果の別フィールドに入れる。
const BOOLEAN_OPTION_BY_FLAG = new Map<
  string,
  keyof ServeOptions | 'open' | 'open-with-auth' | 'http-bridge'
>([
  ['require-auth', 'requireAuth'],
  ['enable-session-shell', 'enableSessionShell'],
  ['web', 'serveWebShell'],
  ['open', 'open'],
  ['open-with-auth', 'open-with-auth'],
  ['token-qr', 'tokenQr'],
  ['http-bridge', 'http-bridge'],
  ['allow-private-auth-base-url', 'allowPrivateAuthBaseUrl'],
  ['experimental-lsp', 'experimentalLsp'],
  ['restore-ask-user-question', 'restoreAskUserQuestion'],
  ['rate-limit', 'rateLimit'],
  ['load-admission', 'loadAdmission'],
]);

function invertOptionMap<T extends string>(
  source: Map<T, string>,
): Map<string, T> {
  const out = new Map<string, T>();
  for (const [target, flag] of source) {
    out.set(flag, target);
  }
  return out;
}

// 【補足】値付きオプションの値を読む。`--flag=value` 形式なら inlineValue を、そうでなければ次の
// 引数を値とする（次が無い・`-` で始まる場合は null → 呼び出し側でフォールバック）。
// nextIndex は解析ループが次に進むべき位置。
function readOptionValue(
  argv: readonly string[],
  index: number,
  inlineValue: string | undefined,
): { value: string; nextIndex: number } | null {
  if (inlineValue !== undefined) {
    return { value: inlineValue, nextIndex: index };
  }
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('-')) {
    return null;
  }
  return { value, nextIndex: index + 1 };
}

function parseNumber(value: string): number | null {
  if (value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function parseBooleanValue(value: string): boolean | null {
  if (value === 'true') return true;
  if (value === 'false') return false;
  return null;
}

// 【補足】環境変数を正の整数として解釈する。未設定/空なら undefined（＝未指定）、不正な値なら
// NaN を返し、後段の getRateLimitValidationError() でエラーとして検出させる。
function parsePositiveIntegerEnv(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  const trimmed = raw?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return Number.NaN;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : Number.NaN;
}

function isTruthyEnv(value: string | undefined): boolean {
  return value === '1' || value === 'true';
}

function writeStderrLine(line: string): void {
  process.stderr.write(line.endsWith('\n') ? line : `${line}\n`);
}

// 【補足】キー名を動的に指定して ServeOptions に値を設定する。各キーの型が異なるため、
// `as unknown as Record<string, unknown>` で型検査を意図的に迂回している（Java の生の Map への
// キャストに近い）。値の型の正しさは各対応表で保証する前提。
function setServeOption(
  options: ServeOptions,
  key: keyof ServeOptions,
  value: unknown,
): void {
  (options as unknown as Record<string, unknown>)[key] = value;
}

// 【補足】レート制限関連の数値を検証し、不正ならエラーメッセージ、問題なければ null を返す。
// `as const` を付けた配列リテラルにより、分割代入した name/value の型が正確に推論される。
function getRateLimitValidationError(options: ServeOptions): string | null {
  for (const [name, value] of [
    ['--rate-limit-prompt', options.rateLimitPrompt],
    ['--rate-limit-mutation', options.rateLimitMutation],
    ['--rate-limit-read', options.rateLimitRead],
  ] as const) {
    if (
      value !== undefined &&
      (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0)
    ) {
      return `qwen serve: ${name} must be a positive integer.`;
    }
  }
  if (
    options.rateLimitWindowMs !== undefined &&
    (!Number.isFinite(options.rateLimitWindowMs) ||
      !Number.isInteger(options.rateLimitWindowMs) ||
      options.rateLimitWindowMs < 1000)
  ) {
    return 'qwen serve: --rate-limit-window-ms must be an integer >= 1000.';
  }
  return null;
}

// 【補足】解析済みオプションの値域チェック（yargs 経路の commands/serve.ts と同じ検証を行う）。
// MCP 予算、保留プロンプト上限、イベントリングのバイト数、リプレイ上限、ジャーナル上限、
// メモリ予算を確認する。最初に見つかったエラーのメッセージを返す。
function getServeFastPathValidationError(
  parsed: ParsedServeFastPath,
): string | null {
  const mcpClientBudget = parsed.options.mcpClientBudget;
  if (
    mcpClientBudget !== undefined &&
    (!Number.isFinite(mcpClientBudget) ||
      !Number.isInteger(mcpClientBudget) ||
      mcpClientBudget <= 0)
  ) {
    return 'qwen serve: --mcp-client-budget must be a positive integer.';
  }

  if (
    parsed.options.mcpBudgetMode === 'enforce' &&
    mcpClientBudget === undefined
  ) {
    return 'qwen serve: --mcp-budget-mode=enforce requires --mcp-client-budget=N.';
  }

  const maxPendingPromptsPerSession =
    parsed.options.maxPendingPromptsPerSession;
  if (
    maxPendingPromptsPerSession !== undefined &&
    maxPendingPromptsPerSession !== Number.POSITIVE_INFINITY &&
    (!Number.isFinite(maxPendingPromptsPerSession) ||
      !Number.isInteger(maxPendingPromptsPerSession) ||
      maxPendingPromptsPerSession < 0)
  ) {
    return 'qwen serve: --max-pending-prompts-per-session must be a non-negative integer (0 / Infinity = unlimited).';
  }

  try {
    normalizeMaxRingBytes(parsed.options.eventRingMaxBytes);
  } catch (error) {
    return `qwen serve: ${error instanceof Error ? error.message : String(error)}`;
  }

  const compactedReplayMaxBytes = parsed.options.compactedReplayMaxBytes;
  if (
    compactedReplayMaxBytes !== undefined &&
    (!Number.isSafeInteger(compactedReplayMaxBytes) ||
      compactedReplayMaxBytes < 1 ||
      compactedReplayMaxBytes > MAX_COMPACTED_REPLAY_MAX_BYTES)
  ) {
    return (
      'qwen serve: --compacted-replay-max-bytes must be a positive ' +
      `safe integer in [1, ${MAX_COMPACTED_REPLAY_MAX_BYTES}].`
    );
  }

  const maxJournalEvents = parsed.options.maxJournalEvents;
  if (
    maxJournalEvents !== undefined &&
    (!Number.isSafeInteger(maxJournalEvents) || maxJournalEvents < 1)
  ) {
    return 'qwen serve: --max-journal-events must be a positive safe integer.';
  }

  const maxJournalBytes = parsed.options.maxJournalBytes;
  if (
    maxJournalBytes !== undefined &&
    (!Number.isSafeInteger(maxJournalBytes) || maxJournalBytes < 1)
  ) {
    return 'qwen serve: --max-journal-bytes must be a positive safe integer.';
  }

  const memoryBudgetMb = parsed.options.memoryBudgetMb;
  if (memoryBudgetMb !== undefined && !isValidMemoryBudgetMb(memoryBudgetMb)) {
    return memoryBudgetRangeError();
  }

  return null;
}

// 【補足】決して解決しない Promise。サーバー稼働中に tryRunServeFastPath() から戻らないように
// （cli.ts が後続の処理に進まないように）するためのもの。HTTP サーバーなどが動いている限り
// Node.js のイベントループは生き続け、プロセスは終了しない。
function blockForever(): Promise<never> {
  return new Promise<never>(() => {});
}

// 【補足】HTTP リスナーの起動後に、遅延起動されるランタイム（ACP 子プロセス等）の準備完了を待つ。
// 起動がキャンセルされた場合（RUNTIME_STARTUP_CANCELLED_MESSAGE）は正常扱いで戻り、それ以外の
// 失敗ならエラーを出力してサーバーを閉じ、終了コード 1 でプロセスを終了する。
export async function waitForServeRuntimeOrExit(
  handle: Pick<RunHandle, 'runtimeReady' | 'close'>,
): Promise<void> {
  try {
    await handle.runtimeReady;
  } catch (err) {
    if (
      err instanceof Error &&
      err.message === RUNTIME_STARTUP_CANCELLED_MESSAGE
    ) {
      return;
    }
    writeStderrLine(
      `qwen serve: runtime startup failed after listener was ready: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    await handle.close().catch(() => undefined);
    process.exit(1);
  }
}

// 【補足】レート制限の既定値を環境変数から補う。--rate-limit が明示されていなければ
// QWEN_SERVE_RATE_LIMIT で有効化でき、有効時は各上限値を QWEN_SERVE_RATE_LIMIT_* から
// （CLI で未指定のものだけ `??=` で）埋める。
function applyRateLimitEnvDefaults(
  options: ServeOptions,
  env: NodeJS.ProcessEnv,
): void {
  if (
    options.rateLimit === undefined &&
    isTruthyEnv(env['QWEN_SERVE_RATE_LIMIT'])
  ) {
    options.rateLimit = true;
  }
  if (options.rateLimit) {
    options.rateLimitPrompt ??= parsePositiveIntegerEnv(
      env['QWEN_SERVE_RATE_LIMIT_PROMPT'],
    );
    options.rateLimitMutation ??= parsePositiveIntegerEnv(
      env['QWEN_SERVE_RATE_LIMIT_MUTATION'],
    );
    options.rateLimitRead ??= parsePositiveIntegerEnv(
      env['QWEN_SERVE_RATE_LIMIT_READ'],
    );
    options.rateLimitWindowMs ??= parsePositiveIntegerEnv(
      env['QWEN_SERVE_RATE_LIMIT_WINDOW_MS'],
    );
  }
}

// 【補足】レート制限が無効なら、個別の調整値を削除して後段の検証・適用の対象外にする。
function discardRateLimitTuningWhenDisabled(options: ServeOptions): void {
  if (options.rateLimit === true) return;
  delete options.rateLimitPrompt;
  delete options.rateLimitMutation;
  delete options.rateLimitRead;
  delete options.rateLimitWindowMs;
}

// 【補足】fast-path-settings.ts を動的 import（`await import(...)`）し、ホームの .env の取り込み →
// 設定の軽量読み込み → .env/settings.env の process.env への反映、を順に行う。
// 動的 import にしているのは、この重い処理を fast path が成立する場合だけ読み込むため。
export async function bootstrapServeFastPathEnvironment(
  workspace: string | undefined,
): Promise<ServeFastPathSettings | undefined> {
  const {
    loadServeFastPathEnvironment,
    loadServeFastPathSettings,
    preResolveServeFastPathHomeEnvOverrides,
  } = await import('./fast-path-settings.js');
  preResolveServeFastPathHomeEnvOverrides();
  const workspaceDir = workspace ?? process.cwd();
  const settings = loadServeFastPathSettings(workspaceDir);
  loadServeFastPathEnvironment(settings, workspaceDir);
  return settings;
}

// 【補足】`serve` サブコマンドの引数を軽量に解析する。
// 手順:
// 1. argv を正規化し、先頭が 'serve' でない・ヘルプ/バージョン指定ならフォールバック
// 2. 既定値（127.0.0.1:4170、http-bridge モード）で ServeOptions を用意
// 3. `--` 以外で始まる位置引数や `--` 区切りがあればフォールバック
// 4. 各フラグを 真偽値 → 数値 → 文字列 → 個別対応（memory-pressure-mode 等）の順に照合し、
//    どれにも当たらない未知のフラグはフォールバック
// 5. 列挙値（mcp-budget-mode、memoryProjectScope）を検証し、MCP 予算モードの既定値を決める
//    （予算指定ありなら 'warn'、なしなら 'off'）
// 6. レート制限の環境変数既定値を適用して結果を返す
// env は既定で process.env だが、テストから差し替えられるよう引数になっている。
export function parseServeFastPathArgs(
  rawArgv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): ServeFastPathParseResult {
  const argv = normalizeServeFastPathArgv(rawArgv);
  if (argv[0] !== 'serve') return { kind: 'fallback' };
  if (argv.some((arg) => HELP_AND_VERSION_FLAGS.has(arg))) {
    return { kind: 'fallback' };
  }

  // Keep this lightweight mirror in sync with commands/serve.ts; unsupported
  // flags intentionally fall back to the full yargs parser.
  // この軽量な鏡写し実装は commands/serve.ts と同期させておくこと。未対応のフラグは
  // 意図的に完全版の yargs パーサーへフォールバックさせる。
  const options: ServeOptions = {
    hostname: '127.0.0.1',
    mode: 'http-bridge',
    port: 4170,
  };
  let open = false;
  let openWithAuth = false;
  let httpBridge = true;
  let mcpBudgetModeRaw: string | undefined;
  let mcpClientBudget: number | undefined;
  let explicitRateLimit: boolean | undefined;

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') return { kind: 'fallback' };
    if (!arg.startsWith('--')) return { kind: 'fallback' };

    const withoutPrefix = arg.slice(2);
    const equalsIndex = withoutPrefix.indexOf('=');
    const rawFlag =
      equalsIndex === -1 ? withoutPrefix : withoutPrefix.slice(0, equalsIndex);
    const inlineValue =
      equalsIndex === -1 ? undefined : withoutPrefix.slice(equalsIndex + 1);
    const negated = rawFlag.startsWith('no-');
    const flag = negated ? rawFlag.slice(3) : rawFlag;

    // 【補足】真偽値フラグ。`--no-x=true` のように否定形に値を付けた曖昧な指定はフォールバック。
    const booleanTarget = BOOLEAN_OPTION_BY_FLAG.get(flag);
    if (booleanTarget) {
      let value = !negated;
      if (inlineValue !== undefined) {
        const parsed = parseBooleanValue(inlineValue);
        if (parsed === null || negated) return { kind: 'fallback' };
        value = parsed;
      }
      if (booleanTarget === 'open') {
        open = value;
      } else if (booleanTarget === 'open-with-auth') {
        openWithAuth = value;
      } else if (booleanTarget === 'http-bridge') {
        httpBridge = value;
      } else {
        setServeOption(options, booleanTarget, value);
        if (booleanTarget === 'rateLimit') {
          explicitRateLimit = value;
        }
      }
      continue;
    }
    if (negated) return { kind: 'fallback' };

    const numberTarget = NUMBER_OPTION_BY_FLAG.get(flag);
    if (numberTarget) {
      const read = readOptionValue(argv, i, inlineValue);
      if (!read) return { kind: 'fallback' };
      i = read.nextIndex;
      const value = parseNumber(read.value);
      if (value === null) return { kind: 'fallback' };
      if (numberTarget === 'mcp-client-budget') {
        mcpClientBudget = value;
      } else {
        setServeOption(options, numberTarget, value);
      }
      continue;
    }

    const stringTarget = STRING_OPTION_BY_FLAG.get(flag);
    if (stringTarget) {
      const read = readOptionValue(argv, i, inlineValue);
      if (!read) return { kind: 'fallback' };
      i = read.nextIndex;
      // 【補足】--workspace / --conversations-dir の重複指定や空文字列は yargs 側の検証に任せる。
      if (
        (stringTarget === 'workspace' || stringTarget === 'conversationsDir') &&
        (options[stringTarget] !== undefined || read.value === '')
      ) {
        return { kind: 'fallback' };
      }
      setServeOption(options, stringTarget, read.value);
      continue;
    }

    if (flag === 'memory-pressure-mode') {
      const read = readOptionValue(argv, i, inlineValue);
      if (!read) return { kind: 'fallback' };
      i = read.nextIndex;
      // Unlike mcp-budget-mode, which captures the raw value and validates it
      // later, an out-of-range value here falls back to the full yargs path:
      // its `choices` already owns the error message, and letting an unknown
      // string through would put a value in `ServeOptions` that its own type
      // says cannot exist.
      // mcp-budget-mode は生の値を保持して後で検証するが、それと違ってここでは範囲外の値なら
      // 完全版の yargs 経路にフォールバックする。yargs の `choices` が既にエラーメッセージを
      // 持っており、また未知の文字列を通すと `ServeOptions` に「その型自身が存在し得ないと
      // している値」が入ってしまうためである。
      if (read.value !== 'off' && read.value !== 'observe') {
        return { kind: 'fallback' };
      }
      options.memoryPressureMode = read.value;
      continue;
    }

    if (flag === 'child-heap-mode') {
      const read = readOptionValue(argv, i, inlineValue);
      if (!read) return { kind: 'fallback' };
      i = read.nextIndex;
      // Same reasoning as memory-pressure-mode: yargs `choices` already owns
      // the error message for a bad value, and letting an unknown string past
      // here would put a value in `ServeOptions` its own type forbids.
      // memory-pressure-mode と同じ理由: 不正値に対するエラーメッセージは yargs の `choices` が
      // 既に持っており、未知の文字列をここで通すと `ServeOptions` にその型が禁じる値が入ってしまう。
      if (
        read.value !== 'off' &&
        read.value !== 'observe' &&
        read.value !== 'admit' &&
        read.value !== 'enforce'
      ) {
        return { kind: 'fallback' };
      }
      options.childHeapMode = read.value;
      continue;
    }

    if (flag === 'mcp-budget-mode') {
      const read = readOptionValue(argv, i, inlineValue);
      if (!read) return { kind: 'fallback' };
      i = read.nextIndex;
      mcpBudgetModeRaw = read.value;
      continue;
    }

    if (flag === 'allow-origin') {
      const read = readOptionValue(argv, i, inlineValue);
      if (!read) return { kind: 'fallback' };
      i = read.nextIndex;
      options.allowOrigins = [...(options.allowOrigins ?? []), read.value];
      continue;
    }

    return { kind: 'fallback' };
  }

  if (
    mcpBudgetModeRaw !== undefined &&
    mcpBudgetModeRaw !== 'enforce' &&
    mcpBudgetModeRaw !== 'warn' &&
    mcpBudgetModeRaw !== 'off'
  ) {
    return { kind: 'fallback' };
  }

  if (
    options.memoryProjectScope !== undefined &&
    options.memoryProjectScope !== 'git-root' &&
    options.memoryProjectScope !== 'workspace'
  ) {
    return { kind: 'fallback' };
  }

  const mcpBudgetMode =
    (mcpBudgetModeRaw as McpBudgetMode | undefined) ??
    (mcpClientBudget !== undefined ? 'warn' : 'off');
  if (mcpClientBudget !== undefined) options.mcpClientBudget = mcpClientBudget;
  options.mcpBudgetMode = mcpBudgetMode;

  if (explicitRateLimit !== undefined) {
    options.rateLimit = explicitRateLimit;
  }
  applyRateLimitEnvDefaults(options, env);
  return {
    kind: 'serve',
    open: open || openWithAuth,
    openWithAuth,
    httpBridge,
    options,
  };
}

// 【補足】--open 指定時、ランタイムの準備完了を待ってから Web Shell をブラウザで開く。
// 実処理は commands/serve.ts の maybeOpenWebShellBrowser を動的 import して再利用する。
// ランタイム起動失敗時は何もしない（失敗の扱いは waitForServeRuntimeOrExit に任せる）。
async function maybeOpenWebShellBrowser(
  handle: RunHandle,
  open: boolean,
  openWithAuth: boolean,
): Promise<void> {
  if (!open) return;
  try {
    await handle.runtimeReady;
  } catch {
    return;
  }
  const { maybeOpenWebShellBrowser: openBrowser } = await import(
    '../commands/serve.js'
  );
  await openBrowser(handle, true, openWithAuth);
}

// 【補足】承認モードが YOLO（全ツール自動承認）なのにサンドボックスが無効、といった危険な
// 組み合わせのとき、ヘッドレス実行向けの安全警告を stderr に出す。
function emitHeadlessYoloWarning(
  settings: ServeFastPathSettings | undefined,
): void {
  if (!settings) return;
  const warning = getHeadlessYoloSafetyWarning({
    getApprovalMode: () => settings.tools?.approvalMode,
    getSandbox: () => settings.tools?.sandbox,
    getShellExecutionSandbox: () => settings.tools?.executionSandbox,
  });
  if (warning) {
    writeStderrLine(warning);
  }
}

// 【補足】起動時の注意喚起を stderr に出す（未実装のネイティブモード、--token がプロセスの
// コマンドラインから見えてしまう危険、MCP クライアント予算の動作モード）。
function writeServeWarnings(parsed: ParsedServeFastPath): void {
  if (!parsed.httpBridge) {
    writeStderrLine(
      'qwen serve: --no-http-bridge (native mode) is not yet implemented; ' +
        'falling back to http-bridge.',
    );
  }
  if (parsed.options.token) {
    writeStderrLine(
      'qwen serve: --token is visible in the process command line; ' +
        'prefer the QWEN_SERVER_TOKEN env var for any non-trivial deployment.',
    );
  }

  const mcpClientBudget = parsed.options.mcpClientBudget;
  if (mcpClientBudget !== undefined) {
    const resolvedMcpMode = parsed.options.mcpBudgetMode ?? 'warn';
    writeStderrLine(
      `qwen serve: --mcp-client-budget=${mcpClientBudget} mode=${resolvedMcpMode}` +
        (resolvedMcpMode === 'enforce'
          ? ' (servers past the cap will be refused at discovery)'
          : resolvedMcpMode === 'warn'
            ? ` (warnings at >=${Math.ceil(mcpClientBudget * MCP_BUDGET_WARN_FRACTION)}, no refusal)`
            : ''),
    );
  }
}

// 【補足】fast path の入口（cli.ts から呼ばれる）。戻り値 false は「通常経路で処理せよ」の意味。
// 手順:
// 1. 引数を解析（フォールバックなら false）し、値域を検証（不正なら exit(1)）
// 2. 設定と環境変数を軽量に読み込む。失敗したら警告を出して false（通常経路に任せる）。
//    ただしサンドボックス設定の不正（InvalidExecutionSandboxConfigError）は再送出する
// 3. サンドボックスがサポートされているか確認し、レート制限を確定・再検証
// 4. 警告出力、--open-with-auth の適用
// 5. run-qwen-serve.ts の runQwenServe() を動的 import して起動
//    （resolveOnListen: リッスン開始時点で返る、deferRuntimeUntilFirstHealth: --open でなければ
//     最初のヘルスチェックまでランタイム起動を遅延）
// 6. ランタイムの準備を待ち、その後は blockForever() で戻らない
export async function tryRunServeFastPath(
  rawArgv: readonly string[] = process.argv.slice(2),
): Promise<boolean> {
  const parsed = parseServeFastPathArgs(rawArgv);
  if (parsed.kind === 'fallback') return false;

  const validationError =
    getServeFastPathValidationError(parsed) ||
    (parsed.options.rateLimit === true
      ? getRateLimitValidationError(parsed.options)
      : null);
  if (validationError) {
    writeStderrLine(validationError);
    process.exit(1);
  }

  let settings: ServeFastPathSettings | undefined;
  try {
    settings = await bootstrapServeFastPathEnvironment(
      parsed.options.workspace,
    );
  } catch (err) {
    if (err instanceof InvalidExecutionSandboxConfigError) throw err;
    writeStderrLine(
      `qwen serve: fast-path bootstrap failed, falling back to full startup: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return false;
  }
  assertExecutionSandboxSupported(
    settings ?? {},
    'serve / ACP / web terminals',
  );
  applyRateLimitEnvDefaults(parsed.options, process.env);
  discardRateLimitTuningWhenDisabled(parsed.options);

  const rateLimitError = getRateLimitValidationError(parsed.options);
  if (rateLimitError) {
    writeStderrLine(rateLimitError);
    process.exit(1);
  }

  writeServeWarnings(parsed);

  if (parsed.openWithAuth) {
    try {
      const { applyOpenWithAuth } = await import('./open-with-auth.js');
      applyOpenWithAuth(parsed.options);
    } catch (err) {
      writeStderrLine(
        `qwen serve: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exit(1);
    }
  }

  const { runQwenServe } = await import('./run-qwen-serve.js');
  let handle: RunHandle;
  try {
    handle = await runQwenServe(parsed.options, {
      updateRestartArgv: rawArgv,
      ...(settings ? { bootSettings: settings } : {}),
      resolveOnListen: true,
      deferRuntimeUntilFirstHealth: !parsed.open,
    });
    try {
      emitHeadlessYoloWarning(settings);
    } catch {
      // Keep the warning best-effort, matching the yargs serve handler.
      // yargs 側の serve ハンドラーと同様、警告は失敗しても起動を妨げないベストエフォートとする。
    }
    await maybeOpenWebShellBrowser(handle, parsed.open, parsed.openWithAuth);
  } catch (err) {
    writeStderrLine(
      `qwen serve: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }

  await waitForServeRuntimeOrExit(handle);
  await blockForever();
  return true;
}
