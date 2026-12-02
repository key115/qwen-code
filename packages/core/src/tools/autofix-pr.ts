/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * autofix_pr — runs one `qwen autofix-pr` helper from typed parameters,
 * without a shell, so that a permission rule can name the helper (design
 * doc `docs/design/2026-10-21-autofix-pr-command.md`, Sections 6.12 and
 * 6.13). Its `unattended` command lets the fix agent of a watch the user
 * confirmed run its commands without asking.
 *
 * 日本語
 * autofix_pr ―― 型付きパラメータから `qwen autofix-pr` のヘルパーを 1 つ、シェルを介さずに実行する。
 * シェルを介さないので、権限ルールでヘルパーを名指しできる（設計文書
 * `docs/design/2026-10-21-autofix-pr-command.md` の 6.12 節・6.13 節）。`unattended` コマンドは、
 * ユーザーが確認した監視（watch）の修復エージェントが、確認なしでコマンドを実行できるようにする。
 *
 * 【補足】このファイルの役割: /autofix-pr スキル（PR を監視し、CI 失敗やレビュー指摘を自動修正して push・返信する
 * 機能）が使う専用ツール。モデルは shell ツールではなくこのツールで各ヘルパー（prepare / snapshot / push /
 * reply / schedule / fix-end など）を呼ぶ。主な構成:
 *   1. 引数検証（validateAutofixPrParams）と CLI 引数への変換（autofixPrArgs）
 *   2. CLI 自身（`qwen autofix-pr <command> ...`、実体は packages/cli/src/commands/autofix-pr/）の子プロセス起動
 *      （runAutofixPrHelper。同一ディレクトリでは直列化）
 *   3. 権限まわり: shell 経由と同じ deny/ask ルールの適用、`watch:confirmed` などの導出パラメータによるルール照合、
 *      PR 側の git フックが走る場合の確認、`unattended`（確認なし実行の許可）のユーザー確認
 *   4. バックグラウンド修復エージェント（試行 attempt）の確定（fix-end）・停止（cleanup）
 * セッション内の記憶（確認済み監視・許可・タスク）は packages/core/src/tools/autofix-pr-grants.ts がメモリ上で管理する。
 * 登録は packages/core/src/config/config.ts の registerLazy(ToolNames.AUTOFIX_PR, ...)。
 */

import { accessSync, constants, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/approval-mode.js';
import {
  buildPermissionCheckContext,
  evaluatePermissionRules,
} from '../core/permission-helpers.js';
import type { PermissionDecision } from '../permissions/types.js';
import { getShellContextEnvVars } from '../services/shellContextEnv.js';
import {
  ShellExecutionService,
  type ShellOutputEvent,
} from '../services/shellExecutionService.js';
import { resolveInteractionMode } from '../core/prompts.js';
import { getErrorMessage } from '../utils/errors.js';
import { execCommand } from '../utils/shell-utils.js';
import { getJsInterpreterCommand } from '../utils/runtime-info.js';
import { sanitizeChildEnv } from '../utils/sanitize-child-env.js';
import { sessionIdContext } from '../utils/sessionIdContext.js';
import { normalizePathEnvForWindows } from '../utils/windowsPath.js';
import { ToolErrorType } from './tool-error.js';
import { ToolDisplayNames, ToolNames } from './tool-names.js';
import type {
  ToolCallConfirmationDetails,
  ToolConfirmationOutcome,
  ToolExecuteConfirmationDetails,
  ToolInfoConfirmationDetails,
  ToolInvocation,
  ToolResult,
} from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import {
  backgroundFixOf,
  canonicalWorktreePath,
  settleBackgroundFix,
  confirmedWatch,
  forgetConfirmedWatch,
  grantUnattendedFixes,
  recordConfirmedWatch,
  recordWatchTask,
  revokeUnattendedFixes,
  unattendedFixGranted,
  type BackgroundFix,
  type ConfirmedWatch,
} from './autofix-pr-grants.js';

// 【補足】実行できるヘルパー（サブコマンド）の一覧。`as const` で読み取り専用のタプル型にし、
// 下の AutofixPrCommand 型（要素のユニオン型 'prepare' | 'snapshot' | ...）の元にしている。
export const AUTOFIX_PR_COMMANDS = [
  'prepare',
  'snapshot',
  'ci-log',
  'push',
  'sync',
  'reply',
  'rerun',
  'schedule',
  'fix-end',
  'status',
  'cleanup',
  'unattended',
  'attended',
] as const;

export type AutofixPrCommand = (typeof AUTOFIX_PR_COMMANDS)[number];

// 【補足】モデルから渡される引数。snake_case の名前は CLI の `--kebab-case` オプションに対応する
// （autofixPrArgs() で変換）。どのコマンドがどのオプションを取るかは下の OPTIONS 表で決まる。
export interface AutofixPrParams {
  command: AutofixPrCommand;
  pr?: number;
  repo?: string;
  host?: string;
  take_over?: boolean;
  in_place?: boolean;
  watch?: boolean;
  task?: string;
  run_id?: string;
  lines?: number;
  plan?: string;
  no_post?: boolean;
  no_resolve?: boolean;
  discard?: boolean;
  every?: number;
  no_reply?: boolean;
  instructions?: boolean;
  again?: boolean;
  attempt?: string;
  snapshot_round?: string;
}

// 【補足】`Exclude<keyof T, ...>` は「T のキー名のユニオンから指定キーを除いた型」。ここでは command と pr 以外の
// オプション名の集合を型として表す。
type OptionName = Exclude<keyof AutofixPrParams, 'command' | 'pr'>;

/** The options each command takes; any other is a refusal. （各コマンドが受け付けるオプション。それ以外を渡すと拒否される） */
const OPTIONS: Readonly<Record<AutofixPrCommand, readonly OptionName[]>> = {
  prepare: ['repo', 'host', 'take_over', 'in_place', 'watch'],
  snapshot: ['repo', 'host', 'task'],
  'ci-log': ['run_id', 'lines', 'task'],
  push: ['task', 'snapshot_round'],
  sync: ['discard', 'task'],
  reply: ['plan', 'no_post', 'no_resolve', 'task'],
  rerun: ['run_id', 'task'],
  schedule: ['every', 'no_reply', 'no_resolve', 'instructions', 'again'],
  'fix-end': ['attempt', 'task'],
  status: [],
  cleanup: ['take_over'],
  unattended: [],
  attended: [],
};

// 【補足】コマンドごとの必須オプション（`Partial<...>` なので、記載のないコマンドは必須なし）。
const REQUIRED: Partial<Record<AutofixPrCommand, readonly OptionName[]>> = {
  prepare: ['repo'],
  'ci-log': ['run_id'],
  reply: ['plan'],
  rerun: ['run_id'],
  'fix-end': ['attempt'],
};

// 【補足】真偽値オプション（CLI では値なしのフラグ `--name` になる）と整数オプションの集合。型検査に使う。
const BOOLEAN_OPTIONS = new Set<OptionName>([
  'take_over',
  'in_place',
  'watch',
  'no_post',
  'no_resolve',
  'discard',
  'no_reply',
  'instructions',
  'again',
]);

const INTEGER_OPTIONS = new Set<OptionName>(['lines', 'every']);

// Shapes a helper would accept anyway; checked here so that no value can
// read as an option of its own.
// ヘルパーがどのみち受け付ける形式。どの値も単独でオプション（`-` 始まり等）として読まれないよう、ここで検査する。
const STRING_SHAPES: Readonly<Partial<Record<OptionName, RegExp>>> = {
  repo: /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/,
  host: /^[A-Za-z0-9][A-Za-z0-9.-]*(?::\d+)?$/,
  task: /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/,
  // A safe integer: the helper reads it as a number.
  // 安全な整数（Number.MAX_SAFE_INTEGER 以内）: ヘルパーは数値として読むため。
  run_id: /^\d{1,15}$/,
  // The id the session opened a background fix's attempt with.
  // セッションがバックグラウンド修復の試行を開始したときの ID（16 進 12 桁）。
  attempt: /^[0-9a-f]{12}$/,
  // The roundId printed by the initiating snapshot / fix-end.
  // ラウンドを開始した snapshot / fix-end が出力した roundId。
  snapshot_round: /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/,
};

/** Every helper finishes well within this; `push` gives hooks nine minutes. （どのヘルパーもこの時間（10 分）内に十分終わる。`push` は git フックに 9 分を与える） */
export const AUTOFIX_PR_TIMEOUT_MS = 600_000;

// 【補足】出力の上限: stdout は 8 MiB で打ち切り（先頭を保持）、stderr は末尾 16 Ki 文字だけ保持する
// （拒否理由の JSON 行は stderr の最後に出るため末尾を残す）。
const OUTPUT_CAP_BYTES = 8 * 1024 * 1024;
export const STDERR_CAP_CHARS = 16 * 1024;

/**
 * The reply plan the skill writes beside the PR's worktree, and nothing in
 * it: a file the PR's own tree carries must not speak on the PR.
 *
 * 日本語
 * スキルが PR の worktree の隣に書く返信プラン（reply plan）のパスであり、かつ worktree の内側のものではないこと:
 * PR 自身のツリーが含むファイルに、PR 上で発言させてはならない。
 * 【補足】条件: 絶対パスで、末尾が `.qwen/tmp/autofix-pr-<pr>-plan.json`、かつパスのどの要素も
 * worktree ディレクトリ名 `autofix-pr-<pr>`（大文字小文字を無視）ではない。NUL 文字を含むものは拒否。
 */
function isPlanPath(plan: string, pr: number | undefined): boolean {
  if (pr === undefined || plan.includes('\0')) return false;
  const parts = plan.split(/[\\/]+/);
  const n = parts.length;
  return (
    path.isAbsolute(plan) &&
    n >= 3 &&
    parts[n - 1] === `autofix-pr-${pr}-plan.json` &&
    parts[n - 2] === 'tmp' &&
    parts[n - 3] === '.qwen' &&
    // Case-folding file systems read AUTOFIX-PR-<n> as the worktree too.
    // 大文字小文字を区別しないファイルシステムでは AUTOFIX-PR-<n> も worktree として読まれる。
    !parts.some((part) => part.toLowerCase() === `autofix-pr-${pr}`)
  );
}

// 【補足】引数の検証。問題があればエラーメッセージ、なければ null を返す（AutofixPrTool.validateToolParamValues から呼ばれる）。
//   1. command が既知か / pr が正の整数か（status 以外は pr 必須）
//   2. 各オプションがそのコマンドで使えるか（false の真偽値オプションは「既定値」なので無視）と型・形式
//   3. plan は isPlanPath() を満たすこと
//   4. 必須オプションの有無、prepare の watch は in_place と併用必須
export function validateAutofixPrParams(
  params: AutofixPrParams,
): string | null {
  if (!AUTOFIX_PR_COMMANDS.includes(params.command)) {
    return `"command" must be one of: ${AUTOFIX_PR_COMMANDS.join(', ')}.`;
  }
  const command = params.command;
  if (params.pr !== undefined) {
    if (!Number.isSafeInteger(params.pr) || params.pr < 1) {
      return '"pr" must be a positive integer.';
    }
  } else if (command !== 'status') {
    return `"${command}" needs "pr".`;
  }
  const allowed = OPTIONS[command];
  for (const [key, value] of Object.entries(params)) {
    if (key === 'command' || key === 'pr' || value === undefined) continue;
    const option = key as OptionName;
    // An option left at its default says nothing, whichever command it is.
    // 既定値のままのオプションは、どのコマンドであっても何も指定していないのと同じ。
    if (value === false && BOOLEAN_OPTIONS.has(option)) continue;
    if (!allowed.includes(option)) {
      return allowed.length === 0
        ? `"${command}" takes no option but "pr"; got "${key}".`
        : `"${command}" does not take "${key}" (it takes ${allowed.map((o) => `"${o}"`).join(', ')}).`;
    }
    if (BOOLEAN_OPTIONS.has(option)) {
      if (typeof value !== 'boolean') return `"${key}" must be a boolean.`;
    } else if (INTEGER_OPTIONS.has(option)) {
      if (!Number.isSafeInteger(value) || (value as number) < 1) {
        return `"${key}" must be a positive integer.`;
      }
    } else {
      if (typeof value !== 'string' || value === '') {
        return `"${key}" must be a non-empty string.`;
      }
      const shape = STRING_SHAPES[option];
      if (shape && !shape.test(value)) {
        return `"${key}" is not a valid value: ${JSON.stringify(value)}.`;
      }
      if (option === 'plan' && !isPlanPath(value, params.pr)) {
        return `"plan" must be the absolute path of the reply plan the skill writes, <clone>/.qwen/tmp/autofix-pr-${params.pr ?? '<pr>'}-plan.json beside the worktree.`;
      }
    }
  }
  for (const option of REQUIRED[command] ?? []) {
    if (params[option] === undefined) {
      return `"${command}" needs "${option}".`;
    }
  }
  if (
    command === 'prepare' &&
    params.watch === true &&
    params.in_place !== true
  ) {
    return '"watch" needs "in_place".';
  }
  return null;
}

/**
 * The helper's arguments, after `autofix-pr`. Options are passed as
 * `--name=value`, so no value is ever read as an option.
 *
 * 日本語
 * `autofix-pr` の後ろに続くヘルパーの引数列。オプションは `--name=value` 形式で渡すので、値がオプションとして
 * 読まれることは決してない。
 * 【補足】例: { command: 'ci-log', pr: 12, run_id: '345', lines: 50 } → ['ci-log', '12', '345', '--lines=50']。
 * 位置引数（run_id, plan）→ 値付きオプション → フラグの順に並べる。getDescription() の表示にも使われる。
 */
export function autofixPrArgs(params: AutofixPrParams): string[] {
  const args: string[] = [params.command];
  if (params.pr !== undefined) args.push(String(params.pr));
  // The positionals are validated before this (`run_id` is digits, `plan`
  // an absolute path to the plan file); refused here as well, so that no
  // caller can hand the helper a value it would read as an option.
  // 位置引数はこれより前に検証済み（`run_id` は数字、`plan` はプランファイルの絶対パス）だが、ここでも拒否する。
  // どの呼び出し元も、ヘルパーがオプションとして読んでしまう値を渡せないようにするため。
  for (const positional of [params.run_id, params.plan]) {
    if (positional === undefined) continue;
    if (positional.startsWith('-')) {
      throw new TypeError(
        `autofix-pr: ${JSON.stringify(positional)} would read as an option`,
      );
    }
    args.push(positional);
  }
  const value = (name: string, v: string | number | undefined) => {
    if (v !== undefined) args.push(`--${name}=${v}`);
  };
  const flag = (name: string, on: boolean | undefined) => {
    if (on === true) args.push(`--${name}`);
  };
  value('repo', params.repo);
  value('host', params.host);
  value('lines', params.lines);
  value('every', params.every);
  value('task', params.task);
  value('attempt', params.attempt);
  value('snapshot-round', params.snapshot_round);
  flag('take-over', params.take_over);
  flag('in-place', params.in_place);
  flag('watch', params.watch);
  flag('no-post', params.no_post);
  flag('discard', params.discard);
  flag('no-reply', params.no_reply);
  flag('no-resolve', params.no_resolve);
  flag('instructions', params.instructions);
  flag('again', params.again);
  return args;
}

/** The helpers that act on a watch once it is prepared. （prepare 済みの監視に対して作用するヘルパー群） */
const WATCH_COMMANDS = new Set<AutofixPrCommand>([
  'snapshot',
  'ci-log',
  'sync',
  'push',
  'reply',
  'rerun',
  'schedule',
  'fix-end',
  'cleanup',
]);

export type AutofixPrWatchMatch =
  | 'take-over'
  | 'confirmed'
  | 'unconfirmed'
  | 'none';

/**
 * The `watch` rules match besides `command`, derived, never the model's: a
 * take-over is `take-over`; a helper of a watch this session prepared
 * through the tool, from this clone, and `status` still lists as that one
 * is `confirmed`, of any other `unconfirmed`. The skill's rules name
 * `watch:confirmed`, so they let through only the watches the user started
 * or resumed here, while a rule naming `command` alone — a deny rule above
 * all — covers every call of that helper.
 *
 * 日本語
 * `command` に加えて権限ルールが照合する `watch` の値。これは導出値であり、モデルが指定した値ではない:
 * テイクオーバー（take_over）なら `take-over`。このセッションがツール経由で、このクローンから prepare し、
 * かつ `status` がまだ同じ監視として一覧に出している監視に対するヘルパーなら `confirmed`、それ以外の監視なら
 * `unconfirmed`。スキルのルールは `watch:confirmed` を指定するので、ユーザーがここで開始・再開した監視だけを
 * 通す。一方 `command` だけを指定したルール ―― とりわけ deny ルール ―― は、そのヘルパーのすべての呼び出しに及ぶ。
 * 【補足】監視に作用しないコマンド（status / unattended / attended）は 'none'。
 * getPermissionMatchParams() と確認ダイアログの permissionRules で使われる。
 */
export function autofixPrWatchMatch(
  params: AutofixPrParams,
  watchConfirmed: boolean,
): AutofixPrWatchMatch {
  if (params.take_over === true) return 'take-over';
  if (!WATCH_COMMANDS.has(params.command)) return 'none';
  return watchConfirmed ? 'confirmed' : 'unconfirmed';
}

// 【補足】JavaScript のスクリプトファイル（インタプリタ経由で実行するもの）の拡張子判定。
const SCRIPT_ENTRY = /\.(?:mjs|cjs|js)$/i;

// 【補足】通常ファイルで、実行権限（X_OK）があるか。例外（存在しない等）は false。
function isExecutableFile(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The CLI running this session, as `{ executable, args }`. `QWEN_CODE_CLI`
 * comes first, as for every re-invocation of the app; a script entry runs
 * through the JavaScript interpreter, so it needs no execute bit and no
 * shebang, and a Windows `.cmd` shim, which only a shell can run, is
 * skipped. The fallback is the entry this process was started from.
 *
 * 日本語
 * このセッションを動かしている CLI を `{ executable, args }` の形で返す。アプリを再実行するとき常にそうするように、
 * `QWEN_CODE_CLI` を最優先する。スクリプトのエントリは JavaScript インタプリタ経由で実行するので、実行ビットも
 * shebang も要らない。シェルでしか実行できない Windows の `.cmd` シムは飛ばす。
 * 最後の手段は、このプロセスが起動されたときのエントリ（process.argv[1]）。
 * 【補足】env と argv を引数で受け取れるのはテストで差し替えるため（既定値は process.env / process.argv）。
 */
export function resolveAutofixPrLaunch(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
): { executable: string; args: string[] } {
  const interpreter = () => getJsInterpreterCommand(import.meta.url).command;
  const entry = env['QWEN_CODE_CLI'];
  if (entry && path.isAbsolute(entry) && !/\.(?:cmd|bat)$/i.test(entry)) {
    if (SCRIPT_ENTRY.test(entry)) {
      try {
        if (statSync(entry).isFile()) {
          return { executable: interpreter(), args: [entry] };
        }
      } catch {
        // Missing: fall back below.
        // 存在しない: 下のフォールバックへ進む。
      }
    } else if (isExecutableFile(entry)) {
      return { executable: entry, args: [] };
    }
  }
  const script = argv[1];
  if (script && path.isAbsolute(script)) {
    return { executable: interpreter(), args: [script] };
  }
  throw new Error(
    'cannot find the Qwen Code CLI to run: QWEN_CODE_CLI is not usable and this process was not started from a script',
  );
}

// 【補足】解決済みの起動方法のキャッシュ（モジュールスコープ = プロセス内で 1 つ）。
let launch: { executable: string; args: string[] } | undefined;

/**
 * The CLI to run, found once per process: a later change of the
 * environment (a reloaded `.env`) does not move it.
 *
 * 日本語
 * 実行する CLI。プロセスごとに一度だけ解決する: 後で環境が変わっても（`.env` の再読み込みなど）変わらない。
 * 【補足】`??=` は未設定のときだけ右辺を評価して代入する演算子（遅延初期化）。
 */
function autofixPrLaunch(): { executable: string; args: string[] } {
  return (launch ??= resolveAutofixPrLaunch());
}

/** Test-only: finds the CLI again on the next call. （テスト専用: 次回呼び出し時に CLI を解決し直させる） */
export function resetAutofixPrLaunchForTests(): void {
  launch = undefined;
}

// 【補足】ヘルパー 1 回分の実行結果。exitCode が null なのは、起動失敗やシグナルで終了コードが無い場合。
export interface AutofixPrRun {
  exitCode: number | null;
  stdout: string;
  /** stdout went past the cap; what is kept is its start. （stdout が上限を超えた。保持しているのは先頭部分） */
  truncated?: boolean;
  stderr: string;
  /** Why it did not finish on its own: cancelled, timed out, or failed to start. （自力で終了しなかった理由: キャンセル、タイムアウト、起動失敗） */
  failure?: string;
}

// One helper at a time per directory: they share a lock, and one refused
// for it did nothing.
// ディレクトリごとに同時に 1 つのヘルパーだけを実行する: ヘルパー同士はロックを共有しており、
// ロックのせいで拒否されたヘルパーは何もしていない（＝無駄になる）ため。
// 【補足】キーはディレクトリ、値は「そのディレクトリで最後に積まれた処理の完了 Promise」（Promise チェーンによるキュー）。
const queues = new Map<string, Promise<unknown>>();

// 【補足】key ごとに run を直列実行する。前の処理（previous）が終わるか、自分の signal が中断されたら順番（turn）が来る。
// Java でいえばキーごとの単一スレッド Executor に相当するが、ここではスレッドではなく Promise の連鎖で実現している。
function serialized<T>(
  key: string,
  signal: AbortSignal,
  run: () => Promise<T>,
): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  // A call cancelled while it waits returns at once; `run` sees the signal.
  // 待機中にキャンセルされた呼び出しは即座に戻る。`run` 側がシグナルを見て処理する。
  const turn = new Promise<void>((resolve) => {
    const go = () => {
      signal.removeEventListener('abort', go);
      resolve();
    };
    if (signal.aborted) return go();
    signal.addEventListener('abort', go, { once: true });
    previous.then(go, go);
  });
  const next = turn.then(run);
  // The next call waits for this one and, if this one was cancelled while
  // it waited, for the one still running before it.
  // 次の呼び出しはこの呼び出しを待ち、さらにこの呼び出しが待機中にキャンセルされた場合には、その前でまだ
  // 実行中の呼び出しも待つ。
  // 【補足】そのため previous と next の両方の決着（allSettled）を次のキューの末尾にする。キューが空になったら Map から削除。
  const settled = Promise.allSettled([previous, next]).then(() => undefined);
  queues.set(key, settled);
  void settled.then(() => {
    if (queues.get(key) === settled) queues.delete(key);
  });
  return next;
}

// 【補足】`qwen autofix-pr <args...>` を子プロセスとして実行し、結果（終了コード・stdout・stderr）を返す。
// - シェルを介さず ShellExecutionService.executeLaunch() で実行ファイルを直接起動する（引数注入の心配がない）
// - 環境変数: 子プロセス向けに機密を除いた process.env（sanitizeChildEnv）に、セッション ID などを追加
// - 中断: 呼び出し元の signal とタイムアウトを AbortSignal.any() で合成
// - 例外は投げず、起動失敗・タイムアウト・キャンセルは failure に理由を入れて返す
// このファイル内の execute() / claim() / stopFix() / grant() / listedWatches() から呼ばれる。
export async function runAutofixPrHelper(
  config: Config,
  args: readonly string[],
  signal: AbortSignal,
  timeoutMs: number = AUTOFIX_PR_TIMEOUT_MS,
): Promise<AutofixPrRun> {
  const cwd = config.getTargetDir();
  // `status` takes no lock and writes nothing, so it waits for no one: the
  // check before a fix agent starts is not held up by a push.
  // `status` はロックを取らず何も書かないので誰も待たない: 修復エージェント開始前のチェックが push に足止めされない。
  const queue =
    args[0] === 'status'
      ? (run: () => Promise<AutofixPrRun>) => run()
      : (run: () => Promise<AutofixPrRun>) => serialized(cwd, signal, run);
  return queue(async () => {
    if (signal.aborted) {
      return { exitCode: null, stdout: '', stderr: '', failure: 'cancelled' };
    }
    const sessionId = config.getSessionId();
    const env = Object.fromEntries(
      Object.entries({
        ...normalizePathEnvForWindows(sanitizeChildEnv(process.env)),
        QWEN_CODE: '1',
        ...sessionIdContext.run(sessionId, getShellContextEnvVars),
        QWEN_CODE_SESSION_ID: sessionId,
        // A refusal's coded line is the last on stderr, and only the
        // helper's own output may follow it for `codedRefusal`: a warning
        // Node flushes after the line, in whatever shape, would hide it.
        // 拒否を表すコード付きの行は stderr の最後の行であり、`codedRefusal` のためにはその後にヘルパー自身の
        // 出力しか続いてはならない: その行の後に Node が出力する警告は、どんな形であれ、その行を隠してしまう。
        NODE_NO_WARNINGS: '1',
      }).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    );
    // 【補足】undefined の値を除いて Record<string, string> にするため、上で filter の型ガード
    // （`entry is [string, string]`）を使っている。ここではタイムアウト用シグナルと呼び出し元のシグナルを合成する。
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = AbortSignal.any([signal, timeout]);
    let stdout = '';
    let stdoutBytes = 0;
    let truncated = false;
    let stderr = '';
    // 【補足】子プロセスの出力イベントを受け取るコールバック。stderr は末尾 STDERR_CAP_CHARS 文字だけ残し、
    // stdout は OUTPUT_CAP_BYTES に達したら以降を捨てて truncated を立てる。
    const onOutput = (event: ShellOutputEvent) => {
      if (event.type !== 'data' || typeof event.chunk !== 'string') return;
      if (event.stream === 'stderr') {
        stderr = (stderr + event.chunk).slice(-STDERR_CAP_CHARS);
        return;
      }
      if (stdoutBytes >= OUTPUT_CAP_BYTES) {
        truncated = true;
        return;
      }
      stdoutBytes += Buffer.byteLength(event.chunk, 'utf8');
      stdout += event.chunk;
    };
    try {
      const cli = autofixPrLaunch();
      const handle = await ShellExecutionService.executeLaunch(
        {
          executable: cli.executable,
          args: [...cli.args, 'autofix-pr', ...args],
          cwd,
          env,
        },
        onOutput,
        combined,
        false,
        {
          ...config.getShellExecutionConfig(),
          maxBufferedOutputBytes: OUTPUT_CAP_BYTES,
        },
        { streamStdout: true },
      );
      // 【補足】結果の判定順: 起動エラー → タイムアウト → キャンセル → 正常終了（終了コードはそのまま返す）。
      const result = await handle.result;
      if (result.error) {
        return {
          exitCode: null,
          stdout,
          stderr,
          failure: `could not start: ${result.error.message}`,
        };
      }
      if (timeout.aborted) {
        return {
          exitCode: result.exitCode,
          stdout,
          stderr,
          failure: `timed out after ${timeoutMs / 60_000} minutes`,
        };
      }
      if (result.aborted) {
        return {
          exitCode: result.exitCode,
          stdout,
          stderr,
          failure: 'cancelled',
        };
      }
      return {
        exitCode: result.exitCode,
        stdout,
        stderr,
        ...(truncated ? { truncated } : {}),
      };
    } catch (error) {
      return {
        exitCode: null,
        stdout,
        stderr,
        failure: `could not start: ${getErrorMessage(error)}`,
      };
    }
  });
}

/**
 * The watch of `pr` this session prepared through the tool from the
 * directory it is in now: after `/cd` to another clone, a watch of that
 * number there is another one.
 *
 * 日本語
 * このセッションが、今いるディレクトリからツール経由で prepare した `pr` の監視。`/cd` で別のクローンへ
 * 移動した後は、そこにある同じ番号の監視は別物として扱う。
 * 【補足】記録自体は autofix-pr-grants.ts の confirmedWatch()（メモリ上）。targetDir が一致しなければ undefined。
 */
function preparedWatch(config: Config, pr: number): ConfirmedWatch | undefined {
  const watch = confirmedWatch(config.getSessionId(), pr);
  return watch?.targetDir === config.getTargetDir() ? watch : undefined;
}

// 【補足】`autofix-pr status` が出力する監視 1 件分の形。外部プロセス（かつ PR のコードが触れうる状態ファイル）
// 由来の信頼できないデータなので、全プロパティを unknown として受け、使う箇所で型を確かめる。
interface WatchStatusLike {
  pr?: unknown;
  repo?: unknown;
  host?: unknown;
  preparedAt?: unknown;
  thisSession?: unknown;
  ended?: unknown;
  worktreePath?: unknown;
  worktreeExists?: unknown;
  gitTrusted?: unknown;
  inPlace?: unknown;
}

/** Whether `status` lists `watch` as the one `prepared` recorded. （`status` が一覧に出した `watch` が、`prepared` に記録したものと同じ監視か） */
// 【補足】PR 番号・リポジトリ（大文字小文字無視）・ホスト（記録があれば）・preparedAt・worktree の実パスがすべて一致すること。
function listsPrepared(
  prepared: ConfirmedWatch,
  watch: WatchStatusLike,
): boolean {
  return (
    watch.pr === prepared.pr &&
    typeof watch.repo === 'string' &&
    watch.repo.toLowerCase() === prepared.repo.toLowerCase() &&
    (prepared.host === null ||
      (typeof watch.host === 'string' &&
        watch.host.toLowerCase() === prepared.host.toLowerCase())) &&
    (watch.preparedAt ?? null) === prepared.preparedAt &&
    typeof watch.worktreePath === 'string' &&
    canonicalWorktreePath(watch.worktreePath) === prepared.worktree
  );
}

// 【補足】`autofix-pr status <pr> --no-work` を実行し、出力最終行の JSON から監視の一覧を取り出す。
// 失敗時は `{ refused: 理由 }` を返す（戻り値は「配列か拒否オブジェクト」のユニオン型で、
// 呼び出し側は Array.isArray() で判別する）。
async function listedWatches(
  config: Config,
  pr: number,
  signal: AbortSignal,
): Promise<WatchStatusLike[] | { refused: string }> {
  // Ownership only: `--no-work` skips the git scan of the worktree.
  // 所有者の確認だけ: `--no-work` で worktree の git 走査を省く。
  const run = await runAutofixPrHelper(
    config,
    ['status', String(pr), '--no-work'],
    signal,
  );
  if (run.failure || run.exitCode !== 0) {
    return {
      refused: `\`autofix-pr status ${pr}\` failed: ${run.failure ?? (run.stderr.trim() || `exit ${run.exitCode}`)}`,
    };
  }
  const parsed = lastJsonLine(run.stdout) as { watches?: unknown } | undefined;
  if (!parsed || !Array.isArray(parsed.watches)) {
    return { refused: `\`autofix-pr status ${pr}\` printed no status` };
  }
  return parsed.watches as WatchStatusLike[];
}

/**
 * Whether a helper call acts on the watch this session prepared: the state
 * file the helper reads sits in reach of a round's code, so it must still
 * name that watch — the repository, `preparedAt`, the worktree — and this
 * session, not ended.
 *
 * 日本語
 * ヘルパー呼び出しが、このセッションが prepare した監視に対して作用するか: ヘルパーが読む状態ファイルは
 * ラウンドのコード（PR のコード）から手の届く場所にあるので、それが今もその監視 ―― リポジトリ、`preparedAt`、
 * worktree ―― とこのセッションを指し、終了していないことを確かめなければならない。
 * 【補足】戻り値: 'confirmed'（確認済みの監視）/ 'unconfirmed'（そうでない）/
 * 'hooks'（監視は確認済みだが、push/sync で PR 側のコードを実行しうる git フックが走るので確認が必要）。
 * getDefaultPermission() から呼ばれ、結果は watchConfirmed / prHooks に保存される。
 */
async function stillPrepared(
  config: Config,
  command: AutofixPrCommand,
  pr: number,
  signal: AbortSignal,
): Promise<'confirmed' | 'unconfirmed' | 'hooks'> {
  const prepared = preparedWatch(config, pr);
  if (!prepared) return 'unconfirmed';
  const watches = await listedWatches(config, pr, signal);
  if (!Array.isArray(watches)) return 'unconfirmed';
  const watch = watches.find((w) => w.pr === pr);
  if (
    watch === undefined ||
    !listsPrepared(prepared, watch) ||
    watch.thisSession !== true ||
    watch.ended !== null ||
    // A git directory the tree can write — a submodule's embedded one, say
    // — hands the helper's git commands a config the PR controls.
    // ツリーが書き込める git ディレクトリ（たとえばサブモジュールの埋め込み git ディレクトリ）は、
    // ヘルパーの git コマンドに PR が制御する設定を渡してしまう。
    watch.gitTrusted !== true
  ) {
    return 'unconfirmed';
  }
  // These run git hooks in the worktree. When a hook may run what the PR's
  // tree holds, a watch whose fixes ask must ask for them too. A grant of
  // unattended fixes answers for the hooks as well: its fix agent already
  // runs the PR's code without asking, so asking for its hooks protects
  // nothing — the one flag means both.
  // これら（sync / push）は worktree で git フックを実行する。フックが PR のツリーにあるものを実行しうる場合、
  // 修復のたびに確認を求める監視は、フックについても確認を求めなければならない。確認なしの修復の許可（grant）は
  // フックについても答えたことになる: その修復エージェントはすでに PR のコードを確認なしで実行しているので、
  // フックについて確認しても何も守れない ―― 1 つのフラグが両方を意味する。
  return !HOOK_COMMANDS.has(command) ||
    unattendedFixGranted(config.getSessionId(), prepared.worktree) ||
    !(await hooksMayRunPrCode(prepared.worktree, signal))
    ? 'confirmed'
    : 'hooks';
}

/** The helpers that run git commands with hooks in the worktree. （worktree でフック付きの git コマンドを実行するヘルパー） */
const HOOK_COMMANDS = new Set<AutofixPrCommand>(['sync', 'push']);

/** The hooks a `push` or a `sync` (fetch, merge, switch) makes git run. （`push` や `sync`（fetch・merge・switch）で git が実行するフック） */
const PUSH_SYNC_HOOKS = [
  'pre-push',
  'post-checkout',
  'post-merge',
  'reference-transaction',
];

/**
 * Whether a `push` or `sync` may run code the PR's tree controls through a
 * git hook. A relative `core.hooksPath` (husky's `.husky`) resolves inside
 * the worktree, so the tree supplies the hooks; and a hook installed in the
 * clone's own hooks directory may be a dispatcher (pre-commit, lefthook,
 * husky 4) that runs what a config file in the tree says. So any such hook
 * counts, wherever it lives. Unknown counts as yes.
 *
 * 日本語
 * `push` や `sync` が、git フックを通じて PR のツリーが制御するコードを実行しうるか。相対パスの
 * `core.hooksPath`（husky の `.husky` など）は worktree の中に解決されるので、フックはツリーが供給する。
 * また、クローン自身のフックディレクトリにインストールされたフックも、ツリー内の設定ファイルの指示を実行する
 * ディスパッチャ（pre-commit、lefthook、husky 4）かもしれない。だから該当するフックはどこにあっても数える。
 * 不明な場合は「実行しうる（true）」とみなす。
 * 【補足】判定手順:
 *   1. `git config --get core.hooksPath` が未設定（終了コード 1・出力なし）→ 共通 git ディレクトリの hooks を見る
 *   2. 設定あり → `~` を展開して解決し、worktree の内側なら即 true
 *   3. それ以外のエラー → true
 *   4. フックディレクトリに PUSH_SYNC_HOOKS のどれかが通常ファイルとして存在すれば true
 * 安全側に倒す（fail-closed）設計で、例外も true。
 */
async function hooksMayRunPrCode(
  worktree: string,
  signal: AbortSignal,
): Promise<boolean> {
  const git = (...args: string[]) =>
    execCommand('git', ['-C', worktree, ...args], {
      preserveOutputOnError: true,
      signal,
      timeout: 10_000,
      windowsHide: true,
    });
  try {
    const configured = await git('config', '--get', 'core.hooksPath');
    let dir: string;
    if (configured.code === 1 && configured.stdout.trim() === '') {
      const common = await git('rev-parse', '--git-common-dir');
      if (common.code !== 0) return true;
      dir = path.join(path.resolve(worktree, common.stdout.trim()), 'hooks');
    } else if (configured.code === 0) {
      const value = configured.stdout.trim();
      const expanded =
        value === '~' || value.startsWith('~/')
          ? path.join(os.homedir(), value.slice(1))
          : value;
      dir = path.resolve(worktree, expanded);
      const inside = path.relative(worktree, canonicalWorktreePath(dir));
      if (
        inside !== '..' &&
        !inside.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(inside)
      ) {
        return true;
      }
    } else {
      return true;
    }
    return PUSH_SYNC_HOOKS.some((hook) => {
      try {
        return statSync(path.join(dir, hook)).isFile();
      } catch {
        return false;
      }
    });
  } catch {
    return true;
  }
}

/**
 * Whether the fixes of a watch may run unattended: this session prepared
 * it through the tool, GitHub then said its author can push, and `status`
 * still lists it as this session's, not ended, with that worktree. The
 * state file `status` reads is in reach of a round's code, so it only ever
 * narrows what the confirmed watch allows.
 *
 * 日本語
 * 監視の修復を確認なしで実行してよいか: このセッションがツール経由で prepare し、その後 GitHub が PR の作者に
 * push 権限があると答え、かつ `status` が今もこのセッションの・終了していない・その worktree の監視として
 * 一覧に出していること。`status` が読む状態ファイルはラウンドのコードの手が届く場所にあるので、確認済みの監視が
 * 許す範囲を「狭める」方向にしか使わない。
 * 【補足】戻り値は `{ watch }`（許可）か `{ refused: 理由 }`（拒否）。in-place 監視（ユーザー自身のチェックアウトで
 * 修復する）は常に確認付き（attended）なので拒否する。grant() と、修復エージェント起動時に再確認する check コールバック（autofix-pr-grants.ts 経由）から呼ばれる。
 */
export async function checkUnattendedWatch(
  config: Config,
  pr: number,
  signal: AbortSignal,
): Promise<{ watch: ConfirmedWatch } | { refused: string }> {
  const prepared = preparedWatch(config, pr);
  if (!prepared) {
    return {
      refused: `this session did not start or resume the watch of PR #${pr}`,
    };
  }
  if (!prepared.authorCanPush) {
    return {
      refused: `the author of PR #${pr} cannot push to the repository, so its code is never run unattended`,
    };
  }
  const watches = await listedWatches(config, pr, signal);
  if (!Array.isArray(watches)) return watches;
  const watch = watches.find(
    (w) =>
      w.pr === pr &&
      typeof w.repo === 'string' &&
      w.repo.toLowerCase() === prepared.repo.toLowerCase(),
  );
  if (!watch) {
    return {
      refused: `PR #${pr} of ${prepared.repo} has no watch in this clone`,
    };
  }
  if (
    prepared.host !== null &&
    (typeof watch.host !== 'string' ||
      watch.host.toLowerCase() !== prepared.host.toLowerCase())
  ) {
    return { refused: `PR #${pr} here is a watch of another host` };
  }
  if (watch.thisSession !== true) {
    return { refused: `PR #${pr} is watched by another session` };
  }
  if ((watch.preparedAt ?? null) !== prepared.preparedAt) {
    return {
      refused: `the watch of PR #${pr} was prepared again elsewhere since`,
    };
  }
  if (watch.ended !== null) {
    return { refused: `the watch of PR #${pr} was ended` };
  }
  if (watch.inPlace === true) {
    return {
      refused: `PR #${pr} is an in-place watch: its fixes run in the user's own checkout, always attended`,
    };
  }
  if (
    watch.worktreeExists !== true ||
    typeof watch.worktreePath !== 'string' ||
    canonicalWorktreePath(watch.worktreePath) !== prepared.worktree
  ) {
    return { refused: `the worktree of PR #${pr} is not the one prepared` };
  }
  return { watch: prepared };
}

// 【補足】`prepare` が出力する JSON の形（信頼できない外部データなので unknown で受ける）。recordPrepared() で使う。
interface PreparedLike {
  worktreePath?: unknown;
  host?: unknown;
  preparedAt?: unknown;
  authorCanPush?: unknown;
  tookOver?: unknown;
  inPlace?: unknown;
}

/** How long `cleanup` waits for a stopped fix agent to end. （`cleanup` が、停止させた修復エージェントの終了を待つ時間: 15 秒） */
const FIX_STOP_WAIT_MS = 15_000;

/** A warning Node prints on stderr: its line, the hint it adds, and the
 * frames `--trace-warnings` adds. The helpers this tool runs print none
 * (`NODE_NO_WARNINGS`); this covers one started otherwise.
 *
 * 日本語
 * Node が stderr に出す警告: 警告行、それに付くヒント行、`--trace-warnings` が加えるスタックフレーム行。
 * このツールが起動するヘルパーは（`NODE_NO_WARNINGS` により）何も出さないが、別の方法で起動されたものにも対応する。 */
const NODE_WARNING = /^\(node:\d+\) |^\(Use `node --trace-|^at /;

/**
 * A helper's coded refusal: the JSON line it prints last on stderr —
 * `{"refused":"<code>","next":"<step>","message":"…"}` — verbatim, and what
 * it printed before (what git or `gh` said). Null for a helper that did not
 * get as far: an older CLI, or arguments yargs refused.
 *
 * 日本語
 * ヘルパーのコード付き拒否: stderr の最後に出力される JSON 行
 * `{"refused":"<code>","next":"<step>","message":"…"}` をそのまま（line）と、それより前に出力されたもの
 * （git や `gh` が言ったこと。before）。そこまで到達しなかったヘルパー ―― 古い CLI や、yargs が引数を拒否した場合 ―― では null。
 * 【補足】スキルはこの `next` を見て次の手順を決める（ツール説明文でもそう指示している）。
 */
export function codedRefusal(
  stderr: string,
): { line: string; before: string } | null {
  const lines = stderr.trimEnd().split('\n');
  // The last coded line, followed by nothing but a warning Node printed as
  // the process exited: a line a hook or git printed earlier is not the
  // helper's refusal, even when the helper then died without one.
  // 最後のコード付き行で、その後には（プロセス終了時に Node が出した警告以外）何も続かないもの: フックや git が
  // それ以前に出力した行は、たとえヘルパーがその後拒否行なしで異常終了したとしても、ヘルパーの拒否ではない。
  // 【補足】末尾から走査し、空行と Node の警告は読み飛ばし、`{` で始まらない行に当たったらその時点で null。
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith('{')) {
      if (line === '' || NODE_WARNING.test(line)) continue;
      return null;
    }
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (
        typeof parsed?.['refused'] === 'string' &&
        typeof parsed['next'] === 'string'
      ) {
        const others = [...lines.slice(0, i), ...lines.slice(i + 1)];
        return { line, before: others.join('\n').trim() };
      }
    } catch {
      // Not a coded refusal.
      // コード付きの拒否ではない。
    }
  }
  return null;
}

/** A helper's refusal in one line: its coded refusal, else its last line on
 * stderr, or why it did not finish.
 *
 * 日本語
 * ヘルパーの拒否を 1 行で: コード付きの拒否があればそれ、なければ stderr の最後の行、それも無ければ終了しなかった理由。 */
function helperRefusal(command: string, run: AutofixPrRun): string {
  const coded = run.exitCode === 1 ? codedRefusal(run.stderr) : null;
  if (coded) return `autofix-pr ${command} refused: ${coded.line}`;
  // An older CLI prints a helper's error with its stack: the reason is the
  // line that names the error — the last such, as what `gh` or git printed
  // before the helper threw comes first.
  // 古い CLI はヘルパーのエラーをスタックトレース付きで出力する: 理由はエラー名を含む行（`XxxError: ...`）
  // ―― そのうち最後のもの。ヘルパーが例外を投げる前に `gh` や git が出力した内容の方が先に来るため。
  const lines = run.stderr.split('\n').map((line) => line.trim());
  const named = lines
    .filter((line) => /^(?:[A-Z]\w*)?Error: /.test(line))
    .pop()
    ?.replace(/^(?:[A-Z]\w*)?Error: /, '');
  const said = named ?? lines.filter(Boolean).pop();
  return `autofix-pr ${command} refused: ${said || run.failure || `exit ${run.exitCode}`}`;
}

// 【補足】出力の最終行を JSON として解析する（ヘルパーは結果を最後の 1 行の JSON で出力する約束）。失敗したら undefined。
function lastJsonLine(out: string): unknown {
  try {
    return JSON.parse(out.trim().split('\n').at(-1) ?? '');
  } catch {
    return undefined;
  }
}

// 【補足】1 回の autofix_pr 呼び出し。ツールスケジューラから次の順で呼ばれる:
//   getDefaultPermission()（権限の下調べ・状態の記録）→ requiresUserInteraction() / getPermissionMatchParams()
//   → getConfirmationDetails()（確認ダイアログ）→ execute()
// 下のフィールドは、権限判定の時点で調べた結果を execute() まで持ち越すためのもの。
class AutofixPrInvocation extends BaseToolInvocation<
  AutofixPrParams,
  ToolResult
> {
  /** The `unattended` dialog was answered with a proceed outcome. （`unattended` のダイアログに「続行」系の回答があった） */
  private confirmed = false;
  /** The watch that dialog named; the grant is made for it alone. （そのダイアログが示した監視。許可はその監視に対してだけ与える） */
  private shownWatch: ConfirmedWatch | undefined;
  /** Found when the permission was: the call acts on a watch prepared here. （権限判定時に判明: この呼び出しはここで prepare した監視に作用する） */
  private watchConfirmed = false;
  /** Found when the permission was: the shell route's rules deny it. （権限判定時に判明: シェル経由のルールがこれを拒否する。拒否理由の文字列） */
  private shellDenial: string | null = null;
  /** Found when the permission was: an ask rule of the shell route names it. （権限判定時に判明: シェル経由の ask ルールがこれに該当する） */
  private shellAsks = false;
  /** Found when the permission was: the PR's own git hooks would run. （権限判定時に判明: PR 自身の git フックが実行される） */
  private prHooks = false;

  constructor(
    private readonly config: Config,
    params: AutofixPrParams,
  ) {
    super(params);
  }

  private get isUnattended(): boolean {
    return this.params.command === 'unattended';
  }

  /** `attended` only takes a grant away, so it runs nothing and asks nothing. （`attended` は許可を取り消すだけなので、何も実行せず何も確認しない） */
  private get isAttended(): boolean {
    return this.params.command === 'attended';
  }

  private yolo(): boolean {
    return this.config.getApprovalMode() === ApprovalMode.YOLO;
  }

  getDescription(): string {
    return `autofix-pr ${autofixPrArgs(this.params).join(' ')}`;
  }

  /**
   * Why `unattended` cannot grant anything here, known before any dialog;
   * null when only the user's answer and the watch's status remain.
   *
   * 日本語
   * `unattended` がここで何も許可できない理由（ダイアログを出す前に分かるもの）。残る条件がユーザーの回答と
   * 監視の状態だけなら null。
   * 【補足】拒否条件: PLAN モード / stream-json ホスト（プログラムが応答する）/ --input-file / 信頼されていない
   * フォルダ / セッションエージェントのセッション / この監視を開始・再開していない / PR の作者に push 権限がない。
   * YOLO モードは許可不要なので null（grant() 側で「記録不要」と返す）。
   */
  private unattendedBlocker(): string | null {
    if (this.yolo()) return null;
    if (this.config.getApprovalMode() === ApprovalMode.PLAN) {
      return 'plan mode changes nothing';
    }
    if (
      !this.config.isInteractive() &&
      this.config.getInputFormat?.() === 'stream-json'
    ) {
      // A program answers there; one that wants this runs in YOLO mode.
      // そこではプログラムが応答する。これを望むプログラムは YOLO モードで動かすこと。
      return 'a stream-json host answers for no user';
    }
    if (this.config.getInputFile?.()) {
      return 'a program answers this session through --input-file';
    }
    if (!this.config.isTrustedFolder()) return 'this folder is not trusted';
    if (this.config.isSessionAgentSession?.() === true) {
      return 'a session-agents session always asks';
    }
    const watch = preparedWatch(this.config, this.params.pr!);
    if (!watch) {
      return `this session did not start or resume the watch of PR #${this.params.pr}`;
    }
    if (!watch.authorCanPush) {
      return `the author of PR #${this.params.pr} cannot push to the repository, so its code is never run unattended`;
    }
    return null;
  }

  /**
   * A rule that denies the shell route of this helper — `Bash`, or one
   * naming `qwen autofix-pr` — denies this call too: it runs the same
   * program, with the repository's git hooks.
   *
   * 日本語
   * このヘルパーのシェル経由の実行を拒否するルール ―― `Bash`、または `qwen autofix-pr` を名指しするもの ――
   * はこの呼び出しも拒否する: 同じプログラムを、リポジトリの git フック付きで実行するのだから。
   * 【補足】`qwen autofix-pr ...` という shell ツール呼び出しとして権限ルールを評価し（既定 'ask' から開始）、
   * deny なら拒否理由を、ask ルールに一致したかを asks で返す。shell ルールの迂回路にさせないための仕組み。
   */
  private async asShell(): Promise<{ denial: string | null; asks: boolean }> {
    const pm = this.config.getPermissionManager?.();
    if (!pm) return { denial: null, asks: false };
    const command = `qwen ${this.getDescription()}`;
    const ctx = buildPermissionCheckContext(
      ToolNames.SHELL,
      { command },
      this.config.getTargetDir(),
    );
    const { finalPermission, pmForcedAsk } = await evaluatePermissionRules(
      pm,
      'ask',
      ctx,
    );
    return {
      denial:
        finalPermission === 'deny'
          ? `a permission rule denies \`${command}\` as a shell command, so the tool does not run it either`
          : null,
      // An ask rule for it there asks here too: no skill rule overrides it.
      // そちら（シェル経由）での ask ルールは、ここでも確認を求める: スキルのルールで上書きされることはない。
      asks: pmForcedAsk,
    };
  }

  // 【補足】ツール既定の権限（L3）。'allow' を返すのは「確認すべきことが無い」場合だけ:
  //   attended（取り消しのみ）/ シェルルールで拒否済み（execute() が拒否を返す）/ status（読み取りのみ）/
  //   unattended で YOLO または拒否理由あり。
  // それ以外は 'ask' を返しつつ、監視系コマンドなら stillPrepared() で監視の確認状態を調べて保存する
  // （その結果 `watch:confirmed` のルールに一致すれば、L4 のルールで自動許可されうる）。
  override async getDefaultPermission(
    signal?: AbortSignal,
  ): Promise<PermissionDecision> {
    if (this.isAttended) return 'allow';
    if (!this.isUnattended) {
      const shell = await this.asShell();
      this.shellDenial = shell.denial;
      this.shellAsks = shell.asks;
    }
    // Nothing to ask: execute() gives the refusal.
    // 確認することは無い: execute() が拒否を返す。
    if (this.shellDenial) return 'allow';
    if (this.params.command === 'status') return 'allow';
    // Nothing to ask: YOLO needs no grant, and a refusal needs no answer.
    // 確認することは無い: YOLO には許可が不要で、拒否には回答が不要。
    if (this.isUnattended && (this.yolo() || this.unattendedBlocker())) {
      return 'allow';
    }
    const mode = this.config.getApprovalMode();
    if (
      WATCH_COMMANDS.has(this.params.command) &&
      this.params.take_over !== true &&
      !this.shellAsks &&
      // YOLO asks nothing, and plan mode runs no helper: nothing to find.
      // YOLO は何も確認せず、プランモードはヘルパーを実行しない: 調べることは何も無い。
      mode !== ApprovalMode.YOLO &&
      mode !== ApprovalMode.PLAN
    ) {
      const found = await stillPrepared(
        this.config,
        this.params.command,
        this.params.pr!,
        signal ?? new AbortController().signal,
      );
      this.watchConfirmed = found === 'confirmed';
      this.prHooks = found === 'hooks';
    }
    return 'ask';
  }

  /**
   * `unattended` is confirmed by the user whenever it could grant anything:
   * no rule, no classifier and no host decision stands in for that answer.
   *
   * 日本語
   * `unattended` は、何かを許可しうる場合には必ずユーザーが確認する: どんなルールも、分類器も、ホストの判断も
   * その回答の代わりにはならない。
   */
  override requiresUserInteraction(): boolean {
    // An ask rule for the shell route asks here too, past any allow rule
    // for the tool and the auto-mode classifier; YOLO ignores ask rules,
    // as it does for the shell.
    // シェル経由の ask ルールはここでも確認を求め、ツールに対する allow ルールや auto モードの分類器よりも優先する。
    // YOLO は、シェルの場合と同様に ask ルールを無視する。
    if (this.shellAsks && !this.yolo()) return true;
    // A start lets the watch's rounds push and reply without asking, so in
    // auto mode the classifier does not stand in for the user there — where
    // a user can answer: a headless run keeps its rules, as in default mode.
    // 監視の開始（prepare）は、その後のラウンドが確認なしで push・返信することを許すので、auto モードでも
    // 分類器がユーザーの代わりを務めることはない ―― ユーザーが回答できる場合に限る: ヘッドレス実行では
    // default モードと同様に、そのルールに従う。
    if (
      this.params.command === 'prepare' &&
      this.config.getApprovalMode() === ApprovalMode.AUTO &&
      resolveInteractionMode(this.config) !== 'headless'
    ) {
      return true;
    }
    return this.isUnattended && !this.yolo() && !this.unattendedBlocker();
  }

  // 【補足】権限ルールの照合に使うパラメータ。モデルの指定値に関係なく、`watch` は導出値で必ず上書きする
  // （モデルが `watch: 'confirmed'` を偽って渡してもルールに一致させないため）。
  getPermissionMatchParams(): Record<string, unknown> {
    return {
      ...this.params,
      watch: autofixPrWatchMatch(this.params, this.watchConfirmed),
    };
  }

  // 【補足】確認ダイアログ。unattended は情報ダイアログ（保存できるルールなし、「常に許可」なし）で、
  // 承認されたら confirmed を立て、ダイアログが示した監視を shownWatch に覚える。
  // それ以外は exec ダイアログで、`autofix_pr(command:xxx,watch:yyy)` 形式のルールを「常に許可」で保存できる。
  // ただし毎回確認すべきもの（prepare / schedule / take-over / 未確認の監視 / シェルの ask ルール該当）は
  // 「常に許可」を隠し、警告文を添える。
  override async getConfirmationDetails(): Promise<ToolCallConfirmationDetails> {
    if (this.isUnattended) {
      const pr = this.params.pr!;
      const watch = preparedWatch(this.config, pr);
      this.shownWatch = watch;
      const which = watch
        ? `${watch.repo}#${pr}, worktree ${watch.worktree}`
        : `PR #${pr}`;
      const details: ToolInfoConfirmationDetails = {
        type: 'info',
        title: `Let the fixes of PR #${pr} run without asking`,
        prompt: [
          `Every command the fix agent of this session's watch of ${which} runs — builds, tests, commits — runs without asking, until the watch ends or this session does.`,
          'The agent runs as an agent of a YOLO session would: with your git and gh credentials, able to reach files outside the worktree, past your ask rules; deny rules still apply.',
          'Only for a PR by you or a collaborator. Declined, each command asks first.',
        ].join('\n\n'),
        renderPromptAsPlainText: true,
        hideAlwaysAllow: true,
        // Nothing to save: no rule may stand in for this answer.
        // 保存するものは無い: この回答の代わりになるルールがあってはならない。
        permissionRules: [],
        onConfirm: async (outcome: ToolConfirmationOutcome) => {
          if (String(outcome).startsWith('proceed_')) this.confirmed = true;
        },
      };
      return details;
    }
    const watch = autofixPrWatchMatch(this.params, this.watchConfirmed);
    // A start, a new schedule, a take-over and a helper of a watch not
    // started here are asked each time: a saved rule would let any later
    // one through.
    // 開始（prepare）、新しいスケジュール、テイクオーバー、ここで開始していない監視へのヘルパーは毎回確認する:
    // 保存されたルールがあると、それ以降のどの呼び出しも通してしまうため。
    const askedEachTime =
      this.shellAsks ||
      this.params.command === 'prepare' ||
      this.params.command === 'schedule' ||
      watch === 'take-over' ||
      watch === 'unconfirmed';
    const details: ToolExecuteConfirmationDetails = {
      type: 'exec',
      title: `Run autofix-pr ${this.params.command}`,
      command: `qwen ${this.getDescription()}`,
      rootCommand: 'autofix-pr',
      permissionRules: [
        `${ToolDisplayNames.AUTOFIX_PR}(command:${this.params.command}${watch === 'none' ? '' : `,watch:${watch}`})`,
      ],
      ...(askedEachTime
        ? {
            hideAlwaysAllow: true,
            warnings: [this.startsWatchWarning(watch)],
          }
        : {}),
      onConfirm: async () => {},
    };
    return details;
  }

  // 【補足】毎回確認するダイアログに添える警告文を、確認が必要になった理由に応じて選ぶ
  // （シェルの ask ルール / prepare（in-place・take-over の別）/ cleanup のテイクオーバー / schedule / git フック / 未確認の監視）。
  private startsWatchWarning(watch: AutofixPrWatchMatch): string {
    const pr = this.params.pr;
    if (this.shellAsks) {
      return `An ask rule for \`qwen ${this.getDescription()}\` as a shell command asks for it here too.`;
    }
    if (this.params.command === 'prepare') {
      if (this.params.in_place) {
        return this.params.take_over
          ? `Takes the in-place watch of PR #${pr} over from any other session that holds it: the fix agent works in your own checkout of the PR branch, in the foreground; rounds push what the branch holds — your commits included — and reply on the PR (resolving fixed review threads unless --no-resolve).`
          : `Starts an in-place watch of PR #${pr}: the fix agent works in your own checkout of the PR branch, in the foreground; rounds push what the branch holds — your commits included — and reply on the PR (resolving fixed review threads unless --no-resolve).`;
      }
      return this.params.take_over
        ? `Takes the watch of PR #${pr} over from any other session that holds it: from now on its rounds push to the PR branch and reply on the PR without asking (resolving fixed review threads unless --no-resolve).`
        : `Starts or resumes this session's watch of PR #${pr}: from now on its rounds push to the PR branch and reply on the PR without asking (resolving fixed review threads unless --no-resolve).`;
    }
    if (this.params.command === 'cleanup' && this.params.take_over) {
      return `Stops the watch of PR #${pr}, taking it from any other session that holds it.`;
    }
    if (this.params.command === 'schedule' && watch === 'confirmed') {
      return `Records the scheduled task of the watch of PR #${pr}, replacing any it has.`;
    }
    if (this.prHooks) {
      return `${this.params.command} runs git hooks that may run what the PR's tree holds (a hooks path inside the worktree, or a hook that reads its config there), so it asks unless the watch's fixes run without asking.`;
    }
    return `PR #${pr} is not a watch this session started or resumed.`;
  }

  /**
   * `status` as the helper printed it, each watch with `preparedHere`:
   * whether this session prepared it through the tool, from this clone, so
   * a round's helpers run on it without asking — and `unattended`: whether
   * its fixes run without asking too, and so in the background.
   *
   * 日本語
   * ヘルパーが出力したとおりの `status` に、各監視について `preparedHere` を付け加える: このセッションが
   * ツール経由で、このクローンから prepare したか（そうならラウンドのヘルパーは確認なしで実行される）―― さらに
   * `unattended` も付ける: その修復も確認なしで、したがってバックグラウンドで実行されるか。
   * 【補足】モデル（スキル）はこの 2 つの値を見て、確認が必要か・バックグラウンド修復かを判断する。
   */
  private annotateStatus(out: string): string {
    const parsed = lastJsonLine(out) as { watches?: unknown } | undefined;
    if (!parsed || !Array.isArray(parsed.watches)) return out;
    for (const watch of parsed.watches as Array<Record<string, unknown>>) {
      if (watch === null || typeof watch !== 'object') continue;
      const prepared =
        typeof watch['pr'] === 'number'
          ? preparedWatch(this.config, watch['pr'])
          : undefined;
      const here = prepared !== undefined && listsPrepared(prepared, watch);
      watch['preparedHere'] = here;
      // Its fix agent runs without asking, so in the background.
      // その修復エージェントは確認なしで、したがってバックグラウンドで実行される。
      watch['unattended'] =
        here &&
        unattendedFixGranted(this.config.getSessionId(), prepared.worktree);
    }
    return JSON.stringify(parsed);
  }

  // 【補足】実行の流れ:
  //   1. unattended → grant()、attended → 許可の取り消しのみ
  //   2. シェルルールでの拒否、PLAN モード（status 以外）は拒否
  //   3. バックグラウンド修復（fix）の状態を確定させ、fix-end なら claim()、cleanup なら stopFix()、
  //      修復エージェントが作業中なら status 以外を拒否
  //   4. plan のパスが監視の位置と合っているか確認
  //   5. ヘルパーを実行し、失敗ならコード付き拒否行を先頭にしたエラーを返す
  //   6. 成功時: prepare は監視を記録、schedule はタスクを記録、status は注釈付け、cleanup は監視を忘れる
  async execute(signal: AbortSignal): Promise<ToolResult> {
    if (this.isUnattended) return this.grant(signal);
    if (this.isAttended) {
      revokeUnattendedFixes(this.config.getSessionId(), this.params.pr!);
      const message = `The fix agent of PR #${this.params.pr} asks before its commands, as the approval mode says.`;
      return { llmContent: message, returnDisplay: message };
    }
    const denial = this.shellDenial ?? (await this.asShell()).denial;
    if (denial) {
      return {
        llmContent: denial,
        returnDisplay: denial,
        error: { message: denial, type: ToolErrorType.EXECUTION_DENIED },
      };
    }
    if (
      this.params.command !== 'status' &&
      this.config.getApprovalMode() === ApprovalMode.PLAN
    ) {
      // A rule lets a round's helpers through without the dialog plan mode
      // would block, and each of them writes somewhere.
      // ルールがあると、プランモードならダイアログでブロックされるはずのラウンドのヘルパーがダイアログ無しで通ってしまい、
      // しかもどれもどこかに書き込む（だからここで明示的に拒否する）。
      const message = `autofix-pr ${this.params.command} changes the PR or the worktree: not in plan mode.`;
      return {
        llmContent: message,
        returnDisplay: message,
        error: { message, type: ToolErrorType.EXECUTION_DENIED },
      };
    }
    const sessionId = this.config.getSessionId();
    // 【補足】settleBackgroundFix()（autofix-pr-grants.ts）は、その PR の更新が遅れた試行を破棄し、終了した試行の
    // 停止済みエージェントが落ち着くのを最大 FIX_SETTLE_WAIT_MS 待つ（これから worktree を操作するため）。
    if (this.params.pr !== undefined && this.params.command !== 'status') {
      await settleBackgroundFix({ pr: this.params.pr });
    }
    // By the PR: the session's directory may be a linked worktree of the
    // clone, whose helpers keep the watch beside its main one.
    // PR 番号で引く: セッションのディレクトリはクローンのリンクされた worktree かもしれず、そのヘルパーは
    // 監視をメインのクローンの隣に保持するため（ディレクトリでは引けない）。
    const fix =
      this.params.pr === undefined || this.params.command === 'status'
        ? undefined
        : backgroundFixOf(sessionId, this.params.pr);
    if (this.params.command === 'fix-end') return this.claim(fix, signal);
    if (fix && this.params.command === 'cleanup') {
      const refused = await this.stopFix(fix, signal);
      if (refused) return refused;
    } else if (fix && !fix.ended) {
      // Its agent works in the worktree: whatever the marker says.
      // そのエージェントが worktree で作業中: マーカー（ファイル）が何と言っていようとも。
      const message = `A fix agent of PR #${this.params.pr} is working in its worktree (attempt ${fix.attempt}); its round goes on from its completion notification. Nothing but status runs meanwhile.`;
      return {
        llmContent: message,
        returnDisplay: message,
        error: { message, type: ToolErrorType.EXECUTION_DENIED },
      };
    }
    const misplaced = this.misplacedPlan();
    if (misplaced) {
      return {
        llmContent: misplaced,
        returnDisplay: misplaced,
        error: { message: misplaced, type: ToolErrorType.INVALID_TOOL_PARAMS },
      };
    }
    const run = await runAutofixPrHelper(
      this.config,
      autofixPrArgs(this.params),
      signal,
    );
    const out =
      run.stdout.trim() +
      (run.truncated
        ? `\n[autofix-pr ${this.params.command}: output cut at ${OUTPUT_CAP_BYTES / (1024 * 1024)} MiB]`
        : '');
    if (run.failure || run.exitCode !== 0) {
      const why =
        run.failure ??
        (run.exitCode === null ? 'killed' : `exit ${run.exitCode}`);
      // The skill acts on the coded line's `next`: it comes first.
      // Only a helper that refused exits 1 with the line: a crash or a
      // signal is reported as it was.
      // スキルはコード付き行の `next` に従って動くので、それを先頭に置く。
      // 拒否したヘルパーだけが、その行を出して終了コード 1 で終わる: クラッシュやシグナルはそのまま報告する。
      const coded =
        !run.failure && run.exitCode === 1 ? codedRefusal(run.stderr) : null;
      const message = [
        coded
          ? `autofix-pr ${this.params.command} refused: ${coded.line}`
          : `autofix-pr ${this.params.command} refused (${why}).`,
        coded ? coded.before : run.stderr.trim(),
        out,
      ]
        .filter(Boolean)
        .join('\n');
      return {
        llmContent: message,
        returnDisplay: message,
        error: { message, type: ToolErrorType.EXECUTION_FAILED },
      };
    }
    if (this.params.command === 'prepare') this.recordPrepared(sessionId, out);
    if (this.params.command === 'schedule') this.recordTask(sessionId, out);
    if (this.params.command === 'status' && !run.truncated) {
      const annotated = this.annotateStatus(out);
      return { llmContent: annotated, returnDisplay: annotated };
    }
    if (this.params.command === 'cleanup') {
      forgetConfirmedWatch(sessionId, this.params.pr!);
    }
    return { llmContent: out, returnDisplay: out };
  }

  /**
   * The round claims its background fix's attempt: the agent has ended, and
   * this session holds the attempt. The report adds how the agent ended and
   * what it said, from memory, to what `fix-end` printed.
   *
   * 日本語
   * ラウンドがバックグラウンド修復の試行（attempt）を確定（claim）する: エージェントは終了済みで、このセッションが
   * その試行を保持している。報告には、`fix-end` が出力した内容に加えて、エージェントがどう終わり何を言ったかを
   * （メモリ上の記録から）付け加える。
   * 【補足】手順: 試行 ID の一致と終了済みを確認 → 後始末が落ち着くのを最大 FIX_STOP_WAIT_MS 待つ →
   * セッションが記録したタスク ID で `fix-end` を実行 → スナップショット喪失なら試行を破棄 →
   * 確定（fix.claim()）して、エージェントの結果と監視のオプションを JSON で返す。
   */
  private async claim(
    fix: BackgroundFix | undefined,
    signal: AbortSignal,
  ): Promise<ToolResult> {
    const pr = this.params.pr!;
    const refuse = (message: string): ToolResult => ({
      llmContent: message,
      returnDisplay: message,
      error: { message, type: ToolErrorType.EXECUTION_DENIED },
    });
    if (!fix || fix.attempt !== this.params.attempt) {
      return refuse(
        `Attempt ${this.params.attempt} of PR #${pr} is not this session's to claim: it was dropped, or a round discarded it.`,
      );
    }
    if (!fix.ended) {
      return refuse(
        `The fix agent of PR #${pr} is still working; its round goes on from its completion notification.`,
      );
    }
    // A stopped agent ends when its grace runs out; what its tools were
    // doing gets a little longer to settle before the round acts.
    // 停止されたエージェントは猶予が切れたときに終了する。そのツールが行っていた処理には、ラウンドが動く前に
    // 落ち着くための時間を少しだけ多めに与える。
    await fix.waitSettled(FIX_STOP_WAIT_MS);
    const ended = fix.ended;
    // Under the task this session scheduled, whatever the turn copied.
    // ターンが何をコピーしてきたかに関係なく、このセッションがスケジュールしたタスクの ID で実行する。
    const run = await runAutofixPrHelper(
      this.config,
      autofixPrArgs({ ...this.params, task: fix.task.task }),
      signal,
    );
    // A refusal leaves the attempt to claim again (a helper busy with the
    // lock), until its deadline.
    // 拒否された場合（ロックで忙しいヘルパーなど）は、期限まで試行を再度確定できるよう残しておく。
    if (run.failure || run.exitCode !== 0) {
      return refuse(helperRefusal('fix-end', run));
    }
    const printed = lastJsonLine(run.stdout);
    // Its round's snapshot is gone: no claim will ever take it, so it goes
    // stale now, for the next round to discard and redo.
    // そのラウンドのスナップショットが失われた: どの確定もそれを受け取れないので、今ここで古い（stale）扱いにし、
    // 次のラウンドが破棄してやり直すようにする。
    if (
      printed !== null &&
      typeof printed === 'object' &&
      (printed as { lostSnapshot?: unknown }).lostSnapshot === true
    ) {
      fix.drop();
      return refuse(
        `Attempt ${fix.attempt} of PR #${pr} has lost its round's snapshot: a later round discards and redoes the fix.`,
      );
    }
    fix.claim();
    // The watch's options as this session's `schedule` printed them: the
    // turn goes on with these, whatever the follow-up it read said.
    // このセッションの `schedule` が出力したとおりの監視のオプション: ターンは、読み込んだ後続指示が何と言っていても
    // これらを使って続行する。
    // 【補足】`const { a, b } = obj` は分割代入（destructuring）で、オブジェクトのプロパティを同名の変数に取り出す。
    const { task, reply, resolve, instructions } = fix.task;
    const out = JSON.stringify({
      ...(printed !== null && typeof printed === 'object' ? printed : {}),
      agent: ended,
      watch: { task, reply, resolve: resolve ?? true, instructions },
    });
    return { llmContent: out, returnDisplay: out };
  }

  /**
   * `cleanup` of a PR whose fix runs in the background here: its agent is
   * stopped, with no notification, and its attempt ended before anything is
   * removed — once its body settled, or at most `FIX_STOP_WAIT_MS` after the
   * stop, as a stopped agent's grace runs out.
   *
   * 日本語
   * ここでバックグラウンド修復が動いている PR に対する `cleanup`: そのエージェントは通知なしで停止され、
   * 何かを削除する前にその試行を終了させる ―― 本体の処理が落ち着いた時点か、停止させたエージェントの猶予が
   * 切れる、停止から最大 `FIX_STOP_WAIT_MS` 後に。
   * 【補足】戻り値 null は「続行してよい（cleanup ヘルパーを実行してよい）」、ToolResult は拒否を意味する。
   * エージェント停止はバックグラウンドタスクレジストリ（config.getBackgroundTaskRegistry()）の cancel() で行う。
   */
  private async stopFix(
    fix: BackgroundFix,
    signal: AbortSignal,
  ): Promise<ToolResult | null> {
    const refuse = (message: string): ToolResult => ({
      llmContent: message,
      returnDisplay: message,
      error: { message, type: ToolErrorType.EXECUTION_FAILED },
    });
    if (!fix.ended) {
      if (fix.agentId === null) {
        // Stopped as it launches, with no round to go on: as below, with no
        // notification.
        // 起動途中で停止され、続行するラウンドも無い: 下と同様、通知はしない。
        await fix.abandon({ notify: false });
        return refuse(
          `The fix agent of PR #${this.params.pr} was starting; it stops as it launches: run cleanup again.`,
        );
      }
      this.config
        .getBackgroundTaskRegistry()
        .cancel(fix.agentId, { notify: false });
    }
    // Ended need not be settled: a stopped agent's grace may have run out.
    // 終了済みでも落ち着いているとは限らない: 停止させたエージェントの猶予が切れただけかもしれない。
    await fix.waitSettled(FIX_STOP_WAIT_MS);
    fix.end({ status: 'cancelled', report: '' });
    // The marker goes before the watch: `cleanup` refuses a fresh one. A
    // refusal keeps the attempt, refreshed, for the next stop.
    // マーカーは監視より先に消す: `cleanup` は新しい（有効な）マーカーがあると拒否するため。拒否された場合は、
    // 次の停止のために試行を（更新したうえで）残しておく。
    const run = await runAutofixPrHelper(
      this.config,
      [
        'fix-end',
        String(this.params.pr),
        `--attempt=${fix.attempt}`,
        '--abandon',
      ],
      signal,
    );
    if (run.failure || run.exitCode !== 0) {
      return refuse(helperRefusal('fix-end', run));
    }
    fix.claim();
    return null;
  }

  /** The watch's task as `schedule` printed it: a background fix's round
   * goes on with these options, whatever the state file says later.
   *
   * 日本語
   * `schedule` が出力したとおりの監視のタスク: 後で状態ファイルが何と言っていても、バックグラウンド修復のラウンドは
   * これらのオプションで続行する。
   * 【補足】状態ファイルは PR のコードから改ざんされうるため、セッションのメモリ（recordWatchTask）に控えておく。 */
  private recordTask(sessionId: string, out: string): void {
    const printed = lastJsonLine(out) as
      | {
          task?: unknown;
          reply?: unknown;
          resolve?: unknown;
          instructions?: unknown;
        }
      | undefined;
    if (
      typeof printed?.task === 'string' &&
      typeof printed.reply === 'boolean' &&
      typeof printed.instructions === 'string'
    ) {
      recordWatchTask(sessionId, this.params.pr!, {
        task: printed.task,
        reply: printed.reply,
        ...(typeof printed.resolve === 'boolean'
          ? { resolve: printed.resolve }
          : {}),
        instructions: printed.instructions,
      });
    }
  }

  /**
   * For a watch this session prepared, the plan must sit in the watch's
   * `.qwen/tmp`, as the skill writes it; null when it does. A worktree
   * watch's tmp is the worktree's parent; an in-place watch's worktree IS
   * the user's checkout, so its tmp is inside it.
   *
   * 日本語
   * このセッションが prepare した監視では、プランはスキルが書くとおり監視の `.qwen/tmp` に置かれていなければ
   * ならない。そうなっていれば null。worktree 型の監視の tmp は worktree の親ディレクトリ。in-place 型の監視の
   * worktree はユーザー自身のチェックアウト「そのもの」なので、その tmp はその内側にある。
   * 【補足】validateAutofixPrParams() の isPlanPath() は形だけの検査で、ここでは実際の監視の位置と突き合わせる。
   */
  private misplacedPlan(): string | null {
    if (this.params.plan === undefined) return null;
    const pr = this.params.pr!;
    const watch = preparedWatch(this.config, pr);
    if (!watch) return null;
    const planDir = watch.inPlace
      ? path.join(watch.worktree, '.qwen', 'tmp')
      : path.dirname(watch.worktree);
    const expected = path.join(planDir, `autofix-pr-${pr}-plan.json`);
    const given = path.join(
      canonicalWorktreePath(path.dirname(this.params.plan)),
      path.basename(this.params.plan),
    );
    return given === expected
      ? null
      : `"plan" must be ${expected}, the reply plan beside the worktree of PR #${pr}.`;
  }

  /**
   * Records the watch `prepare` just reported, its author's right to push
   * as GitHub gave it moments ago. A grant for the PR survives only a
   * prepare that reports the watch it was made for: one recreated, taken
   * from another session, or of another repository asks again.
   *
   * 日本語
   * `prepare` がたった今報告した監視を、GitHub がつい先ほど答えた「作者の push 権限」とともに記録する。PR に対する
   * 許可（grant）が生き残るのは、その許可が与えられた監視を報告する prepare の場合だけ: 作り直された監視、
   * 別セッションから引き継いだ監視、別リポジトリの監視では再度確認を求める。
   * 【補足】前回記録と preparedAt・リポジトリ・worktree・作者の push 権限のどれかが違えば、revokeUnattendedFixes() で
   * 許可を取り消してから新しい監視を記録する。
   */
  private recordPrepared(sessionId: string, out: string): void {
    const pr = this.params.pr!;
    const reported = lastJsonLine(out) as PreparedLike | undefined;
    if (!reported || typeof reported.worktreePath !== 'string') {
      forgetConfirmedWatch(sessionId, pr);
      return;
    }
    const before = preparedWatch(this.config, pr);
    const preparedAt =
      typeof reported.preparedAt === 'string' ? reported.preparedAt : null;
    if (
      !before ||
      reported.tookOver === true ||
      before.preparedAt !== preparedAt ||
      before.repo.toLowerCase() !== this.params.repo!.toLowerCase() ||
      before.worktree !== canonicalWorktreePath(reported.worktreePath) ||
      before.authorCanPush !== (reported.authorCanPush === true)
    ) {
      revokeUnattendedFixes(sessionId, pr);
    }
    recordConfirmedWatch(sessionId, {
      pr,
      repo: this.params.repo!,
      host: typeof reported.host === 'string' ? reported.host : null,
      targetDir: this.config.getTargetDir(),
      preparedAt,
      worktree: canonicalWorktreePath(reported.worktreePath),
      inPlace: reported.inPlace === true,
      authorCanPush: reported.authorCanPush === true,
    });
  }

  // 【補足】`unattended` の実処理: 確認なし修復の許可を与える。
  //   1. YOLO なら記録不要、拒否理由があれば拒否、ユーザー未承認なら拒否
  //   2. ダイアログ表示後に監視が変わっていたら拒否（承認した対象と違うものに許可を与えない）
  //   3. checkUnattendedWatch() で status と突き合わせて最終確認
  //   4. grantUnattendedFixes() に 3 つのコールバックを登録:
  //      check = 修復エージェント起動時などの再確認、open = `fix-start` で試行を開始しタスク ID を得る、
  //      close = `fix-end --abandon` で試行を放棄する
  // 修復エージェント本体の起動は packages/core/src/tools/agent/agent.ts 側（autofix-pr-grants.ts の注釈参照）。
  private async grant(signal: AbortSignal): Promise<ToolResult> {
    const pr = this.params.pr!;
    const refuse = (reason: string): ToolResult => {
      const message = `Fixes of PR #${pr} keep asking: ${reason}.`;
      return {
        llmContent: message,
        returnDisplay: message,
        error: { message, type: ToolErrorType.EXECUTION_DENIED },
      };
    };
    if (this.yolo()) {
      const message = `Nothing recorded: YOLO mode already runs every command without asking.`;
      return { llmContent: message, returnDisplay: message };
    }
    const blocker = this.unattendedBlocker();
    if (blocker) return refuse(blocker);
    if (!this.confirmed) return refuse('the user did not confirm it');
    if (
      this.shownWatch === undefined ||
      preparedWatch(this.config, pr) !== this.shownWatch
    ) {
      return refuse('the watch changed after the dialog named it');
    }
    const checked = await checkUnattendedWatch(this.config, pr, signal);
    if ('refused' in checked) return refuse(checked.refused);
    const { worktree } = checked.watch;
    grantUnattendedFixes(this.config.getSessionId(), {
      pr,
      worktree,
      check: async (s) => {
        if (!this.config.isTrustedFolder()) return false;
        const again = await checkUnattendedWatch(this.config, pr, s);
        return !('refused' in again) && again.watch.worktree === worktree;
      },
      open: async (attempt, s) => {
        const run = await runAutofixPrHelper(
          this.config,
          ['fix-start', String(pr), `--attempt=${attempt}`],
          s,
        );
        const printed =
          run.failure || run.exitCode !== 0
            ? undefined
            : (lastJsonLine(run.stdout) as { task?: unknown } | undefined);
        if (typeof printed?.task !== 'string') {
          throw new Error(helperRefusal('fix-start', run));
        }
        return { task: printed.task };
      },
      close: async (attempt) => {
        await runAutofixPrHelper(
          this.config,
          ['fix-end', String(pr), `--attempt=${attempt}`, '--abandon'],
          new AbortController().signal,
        );
      },
    });
    const message = `The fix agent of PR #${pr} runs its commands without asking in ${worktree}, while this session runs the watch.`;
    return { llmContent: message, returnDisplay: message };
  }
}

// 【補足】ツール定義。Kind.Execute（外部コマンドを実行する種別）。説明文で「/autofix-pr スキルからのみ使う」
// 「拒否されたら `next` に従い回避しない」「1 つずつ呼ぶ」ことをモデルに指示している。
// code-mode.ts の DIRECT_ONLY_TOOLS に入っており、exec 内の JavaScript からは呼べない。
export class AutofixPrTool extends BaseDeclarativeTool<
  AutofixPrParams,
  ToolResult
> {
  static readonly Name = ToolNames.AUTOFIX_PR;

  constructor(private readonly config: Config) {
    super(
      AutofixPrTool.Name,
      ToolDisplayNames.AUTOFIX_PR,
      [
        'Runs one `qwen autofix-pr` helper of the /autofix-pr skill and returns the JSON line it prints. Use it only as that skill says; outside it, never.',
        'A failed call is the helper refusing. Its result starts with `autofix-pr <command> refused: ` and then the helper\'s coded line {"refused","next","message"}: act on its `next` as the skill says, never work around it. A refusal without that line is a refusal still: handle it as the skill says. Run calls one at a time.',
        '`command: "unattended"` asks the user whether the fix agent of a watch this session runs may run its commands without asking; `command: "attended"` takes that back, asking nothing.',
      ].join(' '),
      Kind.Execute,
      {
        type: 'object',
        properties: {
          command: {
            type: 'string',
            enum: [...AUTOFIX_PR_COMMANDS],
            description: 'The helper to run.',
          },
          pr: {
            type: 'integer',
            description: 'The pull request number (optional for status).',
          },
          repo: {
            type: 'string',
            description: '<owner>/<repo> (prepare, snapshot): --repo.',
          },
          host: {
            type: 'string',
            description: 'GitHub host (prepare, snapshot): --host.',
          },
          take_over: {
            type: 'boolean',
            description: '--take-over (prepare, cleanup).',
          },
          in_place: {
            type: 'boolean',
            description:
              "--in-place (prepare): fix in the user's own checkout of the PR head branch — attended, never unattended or background, nothing ever discarded.",
          },
          watch: {
            type: 'boolean',
            description:
              '--watch (prepare, with --in-place): record consent for scheduled in-place rounds.',
          },
          task: {
            type: 'string',
            description:
              "The round's task id (snapshot, ci-log, push, sync, reply, rerun): --task.",
          },
          run_id: {
            type: 'string',
            description: 'The workflow run id (ci-log, rerun).',
          },
          lines: {
            type: 'integer',
            description: 'ci-log --lines.',
          },
          plan: {
            type: 'string',
            description: 'Path of the reply plan (reply).',
          },
          no_post: {
            type: 'boolean',
            description: 'reply --no-post.',
          },
          no_resolve: {
            type: 'boolean',
            description: 'reply / schedule --no-resolve.',
          },
          discard: {
            type: 'boolean',
            description: 'sync --discard.',
          },
          every: {
            type: 'integer',
            description: 'schedule --every <minutes>.',
          },
          no_reply: {
            type: 'boolean',
            description: 'schedule --no-reply.',
          },
          instructions: {
            type: 'boolean',
            description: 'schedule --instructions.',
          },
          again: {
            type: 'boolean',
            description: 'schedule --again.',
          },
          attempt: {
            type: 'string',
            description:
              "The background fix's attempt, from its completion notification (fix-end): --attempt.",
          },
          snapshot_round: {
            type: 'string',
            description:
              'push --snapshot-round (the roundId from the initiating snapshot or fix-end).',
          },
        },
        required: ['command'],
        additionalProperties: false,
      },
      false, // isOutputMarkdown — a helper prints JSON （ヘルパーは JSON を出力するので Markdown として描画しない）
      false, // canUpdateOutput （実行中に出力を逐次更新しない）
      true, // shouldDefer — only the /autofix-pr skill calls it （/autofix-pr スキルからしか呼ばれないので遅延ロード）
      false, // alwaysLoad （常時ロードはしない）
      'autofix pr pull request watch helper push reply',
    );
  }

  protected override validateToolParamValues(
    params: AutofixPrParams,
  ): string | null {
    return validateAutofixPrParams(params);
  }

  protected createInvocation(
    params: AutofixPrParams,
  ): ToolInvocation<AutofixPrParams, ToolResult> {
    return new AutofixPrInvocation(this.config, params);
  }
}
