/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { holdTurnResourcesFor } from '../skills/turn-skill-snapshot.js';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HookEventName, HookType } from './types.js';
import { resolveCommandHookTimeoutMs } from './hook-timeout.js';
import { applyHookOutputToInput } from './hook-sequential-input.js';
import type {
  HookConfig,
  HookInput,
  HookOutput,
  HookExecutionResult,
  CommandHookConfig,
  FunctionHookContext,
  PromptHookConfig,
} from './types.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { stripAnsiAndControl } from '../utils/textUtils.js';
import {
  escapeShellArg,
  getShellConfiguration,
  type ShellType,
  type ShellConfiguration,
} from '../utils/shell-utils.js';
import { HttpHookRunner } from './httpHookRunner.js';
import { FunctionHookRunner } from './functionHookRunner.js';
import { PromptHookRunner } from './promptHookRunner.js';
import { AsyncHookRegistry, generateHookId } from './asyncHookRegistry.js';
import type { Config } from '../config/config.js';
import { getShellContextEnvVars } from '../services/shellContextEnv.js';
import { sanitizeChildEnv } from '../utils/sanitize-child-env.js';
import { getJsInterpreterCommand } from '../utils/runtime-info.js';
import {
  HookCommandCgroup,
  HookCommandIsolationUnavailableError,
} from './hook-command-cgroup.js';

// 【補足】このファイルの役割: 実行計画に載ったフックを実際に動かす「実行エンジン」。
// - フック種別ごとに振り分ける: command（シェルコマンドを子プロセスで実行）は本ファイルで直接、
//   http は httpHookRunner.ts、function は functionHookRunner.ts、prompt（LLM に判定させる）は
//   promptHookRunner.ts に委譲する。async: true の command フックは asyncHookRegistry.ts に登録して
//   バックグラウンド実行する。
// - 呼び出し元: packages/core/src/hooks/hookEventHandler.ts の executeHooks() が
//   executeHooksParallel() / executeHooksSequential() を呼ぶ。HookRunner 自体は hookSystem.ts で生成される。
//   ホスト型サーバー（packages/cli/src/serve/managed-hook-runtime.ts, managed-extension-hook.ts）も
//   executeHook() のオプションや commandInvocation() / commandResult() を再利用する。
// - command フックの入出力契約（Claude Code 互換）: 入力 JSON を stdin に渡し、終了コード 0=成功、
//   2=ブロッキングエラー（stderr を理由として扱う）、それ以外=非ブロッキングエラー。stdout が JSON
//   オブジェクトなら構造化出力（HookOutput）として解釈し、そうでなければプレーンテキストとして扱う。
// - ファイルの大部分はプロセス管理: タイムアウト/中断時にフックが起動した子孫プロセスまで確実に終了させる
//   （POSIX はプロセスグループへのシグナル、Windows は taskkill /t、Linux の隔離モードは cgroup）。

const debugLogger = createDebugLogger('TRUSTED_HOOKS');

/**
 * Maximum length for stdout/stderr output (1MB)
 * Prevents memory issues from unbounded output
 *
 * 日本語
 * stdout/stderr 出力の最大長（1MB）。
 * 無制限な出力によるメモリ問題を防ぐ。
 */
const MAX_OUTPUT_LENGTH = 1024 * 1024;

// 【補足】プロセス終了まわりの定数:
// - HOOK_TERMINATE_GRACE_MS: SIGTERM 送信後、SIGKILL に格上げするまでの猶予（ミリ秒）。
// - HOOK_PROCESS_GROUP_POLL_MS: プロセスグループの生存確認をポーリングする間隔。
// - HOOK_CHILD_CLOSE_WAIT_MS: 終了処理後に子プロセスの 'close' イベントを待つ上限。
// - activeHookCgroups: cgroup 隔離で起動した子プロセス → その cgroup の対応表（親終了時の後始末用）。
// - SURVIVING_HOOK_*: 親プロセス終了後も生き残る種類のフック（後述）を監視するスーパーバイザー用。
//   124 は GNU timeout コマンドと同じ「タイムアウトで終了」を表す慣例の終了コード。
const HOOK_TERMINATE_GRACE_MS = 2000;
const HOOK_PROCESS_GROUP_POLL_MS = 50;
const HOOK_CHILD_CLOSE_WAIT_MS = 1000;
const activeHookCgroups = new Map<ChildProcess, HookCommandCgroup>();
const WINDOWS_TASKKILL_TIMEOUT_MS = 2000;
const WINDOWS_TASKKILL = `${process.env['SystemRoot'] || 'C:\\Windows'}\\System32\\taskkill.exe`;
const SURVIVING_HOOK_TIMEOUT_EXIT_CODE = 124;
const SURVIVING_HOOK_SUPERVISOR_GRACE_MS =
  HOOK_TERMINATE_GRACE_MS + HOOK_PROCESS_GROUP_POLL_MS * 2;

// An eval source works in both TypeScript development and the single-file CLI
// bundle without shipping a second executable asset beside the entry point.
//
// 日本語
// eval で実行するソース文字列にしておけば、TypeScript での開発時と単一ファイルの CLI バンドルの
// どちらでも動き、エントリーポイントの横に 2 つ目の実行ファイルを同梱せずに済む。
//
// 【補足】これは「生き残りフック（surviving hook）」用のスーパーバイザー（監視役）プロセスの
// ソースコードで、`node --eval` で別プロセスとして起動される（executeCommandHook() 参照）。
// MessageDisplay / StopFailure / SessionDelete のように、CLI 本体が終了直前・終了後でも完了すべき
// フックは、親から切り離された（detached）このスーパーバイザー配下で実行される。動作:
// 1. 一時ファイルに書かれた入力 JSON を stdin としてフックコマンドを起動し、ファイルを削除。
// 2. fd 3 経由で親へ `pid:<PID>` と `outcome:<結果>` を 1 行ずつ通知する。
// 3. 自前のタイムアウトで SIGTERM → 猶予後 SIGKILL（Windows は taskkill /t）を行う。
// String.raw のテンプレートリテラルなので中身は実行時の文字列であり、`${...}` の部分だけ
// 定数値が埋め込まれる。この文字列の内部にはコメントを追加してはいけない（値が変わるため）。
const SURVIVING_HOOK_SUPERVISOR_SOURCE = String.raw`
'use strict';

const { execFile, spawn } = require('node:child_process');
const { closeSync, openSync, rmSync, writeSync } = require('node:fs');

const [
  inputPath,
  timeoutValue,
  graceValue,
  executable,
  argsValue,
  nodeOptionsValue,
] =
  process.argv.slice(1);
const timeout = Number(timeoutValue);
const grace = Number(graceValue);
const args = JSON.parse(argsValue);
const originalNodeOptions = JSON.parse(nodeOptionsValue);
const pollInterval = ${HOOK_PROCESS_GROUP_POLL_MS};
const timeoutExitCode = ${SURVIVING_HOOK_TIMEOUT_EXIT_CODE};
const signalExitCode = 143;
const statusFd = 3;
let hook;
let rootClosed = false;
let rootExitCode = 1;
let finished = false;
let terminationPromise;
let terminationExitCode;
let timeoutHandle;
let pollHandle;

const sendStatus = (status) => {
  try {
    writeSync(statusFd, status + '\n');
  } catch {}
};

const removeInput = () => {
  try {
    rmSync(inputPath, { force: true });
  } catch {}
};

const signalGroup = (signal) => {
  if (!Number.isSafeInteger(hook?.pid) || hook.pid <= 1) return false;
  try {
    process.kill(-hook.pid, signal);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    try {
      hook.kill(signal);
    } catch {}
    return true;
  }
};

const groupAlive = () => {
  if (!Number.isSafeInteger(hook?.pid) || hook.pid <= 1) return false;
  if (process.platform === 'win32') return hook.exitCode === null;
  try {
    process.kill(-hook.pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
};

const waitForGroupExit = async () => {
  const deadline = Date.now() + grace;
  while (groupAlive() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, pollInterval));
  }
  return !groupAlive();
};

const terminateWindowsTree = () =>
  new Promise((resolve) => {
    if (!hook?.pid) {
      resolve();
      return;
    }
    const taskkill = ${JSON.stringify(WINDOWS_TASKKILL)};
    execFile(
      taskkill,
      ['/f', '/t', '/pid', String(hook.pid)],
      { windowsHide: true, timeout: ${WINDOWS_TASKKILL_TIMEOUT_MS} },
      () => {
        try {
          hook.kill('SIGKILL');
        } catch {}
        resolve();
      },
    );
  });

const terminate = () => {
  if (terminationPromise) return terminationPromise;
  terminationPromise = (async () => {
    if (process.platform === 'win32') {
      await terminateWindowsTree();
      return;
    }
    if (!signalGroup('SIGTERM')) return;
    if (await waitForGroupExit()) return;
    signalGroup('SIGKILL');
  })();
  return terminationPromise;
};

const exit = (code, outcome) => {
  if (finished) return;
  finished = true;
  clearTimeout(timeoutHandle);
  clearInterval(pollHandle);
  removeInput();
  sendStatus('outcome:' + outcome);
  process.exit(code);
};

const handleTerminationSignal = () => {
  terminationExitCode ??= signalExitCode;
  void terminate().then(() => exit(terminationExitCode, 'terminated'));
};

for (const signal of ['SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGTERM']) {
  process.on(signal, handleTerminationSignal);
}

let inputFd;
try {
  inputFd = openSync(inputPath, 'r');
  const hookEnv = { ...process.env };
  if (originalNodeOptions === null) {
    delete hookEnv.NODE_OPTIONS;
  } else {
    hookEnv.NODE_OPTIONS = originalNodeOptions;
  }
  hook = spawn(executable, args, {
    cwd: process.cwd(),
    env: hookEnv,
    stdio: [inputFd, 'ignore', 'ignore'],
    shell: false,
    detached: process.platform !== 'win32',
  });
  sendStatus('pid:' + hook.pid);
  closeSync(inputFd);
  inputFd = undefined;
  removeInput();
} catch {
  if (inputFd !== undefined) {
    try {
      closeSync(inputFd);
    } catch {}
  }
  removeInput();
  exit(1, 'failed');
}

process.on('exit', () => {
  if (!finished && groupAlive()) signalGroup('SIGKILL');
});

hook.on('error', () => {
  void terminate().then(() => exit(1, 'failed'));
});
hook.on('close', (code) => {
  rootClosed = true;
  rootExitCode = code ?? 1;
});

pollHandle = setInterval(() => {
  if (terminationExitCode === undefined && rootClosed && !groupAlive()) {
    exit(rootExitCode, 'completed');
  }
}, pollInterval);

timeoutHandle = setTimeout(() => {
  terminationExitCode = timeoutExitCode;
  void terminate().then(() => exit(terminationExitCode, 'timed_out'));
}, timeout);
`;

// 【補足】実行中の（POSIX 上の）フック子プロセス集合。CLI 本体がシグナルや exit で終了するとき、
// これらを強制終了してゾンビ/孤児プロセスが残らないようにする（registerActivePosixHookProcess 参照）。
const activePosixHookProcesses = new Set<ChildProcess>();
let parentExitCleanupRegistered = false;

/**
 * Exit code constants for hook execution
 * （フック実行の終了コード定数。0=成功、1=非ブロッキングエラー。2 はブロッキングエラーとして別扱い）
 */
const EXIT_CODE_SUCCESS = 0;
const EXIT_CODE_NON_BLOCKING_ERROR = 1;

/**
 * Events whose plain-text stdout on a successful exit is handed to the model
 * as additional context, matching the events Claude Code promotes. Other
 * events keep converting plain text to a system message, even those whose
 * JSON `additionalContext` does reach the model (PostToolUse, SubagentStart,
 * ...), so a hook that merely prints a log line does not start injecting it
 * into tool results or subagent prompts.
 *
 * 日本語
 * 正常終了時のプレーンテキスト stdout を、追加コンテキスト（additional context）としてモデルに
 * 渡すイベント。Claude Code が昇格させるイベントと一致させている。それ以外のイベントでは、
 * JSON の `additionalContext` ならモデルに届くもの（PostToolUse, SubagentStart など）であっても、
 * プレーンテキストはシステムメッセージに変換し続ける。こうすることで、単にログ行を出力するだけの
 * フックが、その内容をツール結果やサブエージェントのプロンプトに注入し始めることを防ぐ。
 *
 * 【補足】ReadonlySet は読み取り専用ビューの型（Java の Collections.unmodifiableSet に相当するが、
 * 実体は普通の Set で、型チェック上だけ変更メソッドが使えない）。
 */
const PLAIN_TEXT_CONTEXT_EVENTS: ReadonlySet<HookEventName> = new Set([
  HookEventName.SessionStart,
  HookEventName.UserPromptSubmit,
  HookEventName.UserPromptExpansion,
  HookEventName.PreCompact,
]);

// 【補足】ESRCH は「該当プロセスが存在しない」ことを示す errno。
function isNoSuchProcessError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ESRCH';
}

// 【補足】プロセスグループ全体にシグナルを送る。process.kill(-pid) のように PID を負数にすると、
// その PID をリーダーとするプロセスグループ全員に届く（POSIX の kill(2) の仕様）。
// 戻り値: 'sent'=送信成功、'gone'=既に存在しない、'failed'=その他の失敗（呼び出し側が代替手段を取る）。
function signalProcessGroup(
  pid: number,
  signal: NodeJS.Signals,
): 'sent' | 'gone' | 'failed' {
  // Negating PID 1 broadcasts to every permitted process on POSIX.
  // POSIX では PID 1 を負にすると（-1）権限のある全プロセスにブロードキャストされてしまう。
  // 【補足】そのため pid <= 1 は危険値として拒否する安全装置。
  if (!Number.isSafeInteger(pid) || pid <= 1) {
    debugLogger.warn(
      `Refusing ${signal} for hook process group ${pid}: not a safe integer greater than 1`,
    );
    return 'gone';
  }
  try {
    process.kill(-pid, signal);
    return 'sent';
  } catch (error) {
    if (isNoSuchProcessError(error)) {
      return 'gone';
    }
    debugLogger.warn(
      `Failed to send ${signal} to hook process group ${pid}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 'failed';
  }
}

// 【補足】シグナル 0 は実際には何も送らず「存在確認」だけを行う慣用句。
function isProcessGroupAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return !isNoSuchProcessError(error);
  }
}

// 【補足】プロセスグループが消えるまで最大 timeoutMs ポーリングで待つ。消えたら true、期限切れなら false。
// `await new Promise(resolve => setTimeout(resolve, ms))` は Java の Thread.sleep に相当する非同期スリープ
// （スレッドをブロックせず、イベントループに制御を返す）。
async function waitForProcessGroupExit(
  pid: number,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (isProcessGroupAlive(pid)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return false;
    }
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(HOOK_PROCESS_GROUP_POLL_MS, remaining)),
    );
  }
  return true;
}

function killDirectChild(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    child.kill(signal);
  } catch {
    // The process already exited.
    // プロセスは既に終了している。
  }
}

// 【補足】CLI 本体の終了時（exit / シグナル受信時）に、実行中の全フックプロセスを SIGKILL する。
// exit ハンドラー内では非同期処理を待てないため、猶予なしで即座に強制終了する同期処理になっている。
function forceKillActivePosixHookProcesses(): void {
  for (const child of activePosixHookProcesses) {
    const unit = activeHookCgroups.get(child);
    if (unit) {
      killDirectChild(child, 'SIGKILL');
      try {
        unit.kill();
      } catch {
        // A failed cgroup cleanup cannot provide a drained receipt.
        // cgroup の後始末に失敗した場合、「プロセスが空になった」証明は得られない（ここでは何もできない）。
      }
      continue;
    }
    const pid = child.pid;
    if (!pid) {
      killDirectChild(child, 'SIGKILL');
      continue;
    }
    if (signalProcessGroup(pid, 'SIGKILL') === 'failed') {
      killDirectChild(child, 'SIGKILL');
    }
  }
}

// 【補足】CLI 本体が SIGINT/SIGTERM 等を受けたときのハンドラー。フックプロセスを殺した後、
// 他にもこのシグナルのリスナーがあればそちらに処理を任せる。自分しかいなければ自分を外して
// 同じシグナルを自プロセスに送り直し、Node.js 既定の終了動作（シグナルによる終了）を再現する。
function handleParentSignal(signal: NodeJS.Signals): void {
  forceKillActivePosixHookProcesses();
  if (
    process
      .listeners(signal)
      .some((listener) => listener !== handleParentSignal)
  ) {
    return;
  }

  process.removeListener(signal, handleParentSignal);
  process.kill(process.pid, signal);
}

// 【補足】フック子プロセスを追跡対象に登録する（Windows は対象外）。最初の 1 件の登録時にだけ
// process の exit/シグナルリスナーを付け、最後の 1 件が外れたら unregister 側でリスナーを外す。
// prependListener で他のリスナーより先に呼ばれるようにしている。
function registerActivePosixHookProcess(child: ChildProcess): void {
  if (process.platform === 'win32' || !child.pid) {
    return;
  }
  activePosixHookProcesses.add(child);
  if (!parentExitCleanupRegistered) {
    process.on('exit', forceKillActivePosixHookProcesses);
    process.prependListener('SIGHUP', handleParentSignal);
    process.prependListener('SIGINT', handleParentSignal);
    process.prependListener('SIGQUIT', handleParentSignal);
    process.prependListener('SIGTERM', handleParentSignal);
    parentExitCleanupRegistered = true;
  }
}

function unregisterActivePosixHookProcess(child: ChildProcess): void {
  activeHookCgroups.delete(child);
  activePosixHookProcesses.delete(child);
  if (activePosixHookProcesses.size === 0 && parentExitCleanupRegistered) {
    process.removeListener('exit', forceKillActivePosixHookProcesses);
    process.removeListener('SIGHUP', handleParentSignal);
    process.removeListener('SIGINT', handleParentSignal);
    process.removeListener('SIGQUIT', handleParentSignal);
    process.removeListener('SIGTERM', handleParentSignal);
    parentExitCleanupRegistered = false;
  }
}

// 【補足】POSIX のプロセスグループを段階的に終了させる:
// 1. SIGTERM を送る（既に存在しなければ終了）。グループ送信に失敗したら signalFallback で直接の子に送る。
// 2. graceMs の間、グループの消滅を待つ。
// 3. まだ残っていれば SIGKILL に格上げする。
async function terminatePosixProcessGroup(
  pid: number,
  graceMs = HOOK_TERMINATE_GRACE_MS,
  signalFallback?: (signal: NodeJS.Signals) => void,
): Promise<void> {
  const termResult = signalProcessGroup(pid, 'SIGTERM');
  if (termResult === 'gone') {
    return;
  }
  if (termResult === 'failed') {
    signalFallback?.('SIGTERM');
  }

  if (await waitForProcessGroupExit(pid, graceMs)) {
    return;
  }

  debugLogger.debug(
    `Hook process group ${pid} did not exit within ${graceMs}ms after SIGTERM; escalating to SIGKILL`,
  );
  const killResult = signalProcessGroup(pid, 'SIGKILL');
  if (killResult === 'failed') {
    signalFallback?.('SIGKILL');
  }
}

async function terminatePosixHookProcessTree(
  child: ChildProcess,
  graceMs = HOOK_TERMINATE_GRACE_MS,
): Promise<void> {
  // executeCommandHook makes child.pid the process-group leader on POSIX.
  // POSIX では executeCommandHook が child.pid をプロセスグループのリーダーにしている
  // （spawn の detached: true による）。
  const pid = child.pid;
  if (!pid) {
    killDirectChild(child, 'SIGKILL');
    return;
  }

  await terminatePosixProcessGroup(pid, graceMs, (signal) =>
    killDirectChild(child, signal),
  );
}

/**
 * `taskkill /f /t` a pid, resolving to false when the kill did not land so the
 * caller can fall back. Windows has no process groups to signal, so the tree
 * walk is the only way to reach a hook's descendants.
 *
 * 日本語
 * 指定 PID に `taskkill /f /t` を実行する。kill が効かなかった場合は false で解決し、呼び出し側が
 * 代替手段を取れるようにする。Windows にはシグナルを送れるプロセスグループが無いため、
 * プロセスツリーをたどる方法がフックの子孫プロセスに届く唯一の手段となる。
 */
async function taskkillProcessTree(pid: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    try {
      execFile(
        WINDOWS_TASKKILL,
        ['/f', '/t', '/pid', pid.toString()],
        {
          windowsHide: true,
          timeout: WINDOWS_TASKKILL_TIMEOUT_MS,
        },
        (error) => {
          if (error) {
            debugLogger.warn(
              `taskkill failed for hook process tree ${pid}: ${error.message}`,
            );
            resolve(false);
            return;
          }
          resolve(true);
        },
      );
    } catch (error) {
      debugLogger.warn(
        `taskkill threw for hook process tree ${pid}: ${error instanceof Error ? error.message : String(error)}`,
      );
      resolve(false);
    }
  });
}

async function terminateWindowsHookProcessTree(
  child: ChildProcess,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const pid = child.pid;
  if (!pid) {
    killDirectChild(child, 'SIGKILL');
    return;
  }

  if (!(await taskkillProcessTree(pid))) {
    killDirectChild(child, 'SIGKILL');
  }
}

// 【補足】OS に応じてフックのプロセスツリー全体を終了させる入口（Windows: taskkill、POSIX: プロセスグループ）。
async function terminateHookProcessTree(
  child: ChildProcess,
  graceMs = HOOK_TERMINATE_GRACE_MS,
): Promise<void> {
  if (process.platform === 'win32') {
    await terminateWindowsHookProcessTree(child);
    return;
  }
  await terminatePosixHookProcessTree(child, graceMs);
}

/**
 * Tri-state `process.kill(pid, 0)` liveness probe for the surviving-hook
 * branch: alive on success or EPERM/EACCES (the process exists but cannot be
 * opened), gone on ESRCH, and unknown on any other errno, which establishes
 * nothing about the pid and must not be silently folded into either answer.
 * File-local on purpose: the shared `isPidAlive` deliberately exposes only
 * the binary answer, and this branch is the only caller that needs the
 * unknown case told apart.
 *
 * 日本語
 * 生き残りフック分岐用の、`process.kill(pid, 0)` による 3 値の生存確認。成功時または EPERM/EACCES
 * （プロセスは存在するが開けない）なら alive、ESRCH なら gone、それ以外の errno は unknown。
 * unknown はその PID について何も確定しないので、どちらかの答えに黙って含めてはならない。
 * あえてファイルローカルにしている: 共有の `isPidAlive` は意図的に 2 値の答えしか公開しておらず、
 * unknown を区別する必要があるのはこの分岐だけだから。
 *
 * 【補足】戻り値の型は判別共用体（discriminated union）で、state が 'unknown' のときだけ
 * detail プロパティが存在することを型で表現している。
 */
function probePidLiveness(
  pid: number,
): { state: 'alive' | 'gone' } | { state: 'unknown'; detail: string } {
  try {
    process.kill(pid, 0);
    return { state: 'alive' };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ESRCH') {
      return { state: 'gone' };
    }
    if (code === 'EPERM' || code === 'EACCES') {
      return { state: 'alive' };
    }
    return {
      state: 'unknown',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

// 【補足】スーパーバイザー配下で動く生き残りフック本体（スーパーバイザーから通知された PID）を終了させる。
// 中断（abort）時に、スーパーバイザー自体の終了とは並行して呼ばれる（executeCommandHook の startTermination）。
// 生き残りフックのタイムアウトは親ではなくスーパーバイザー側が処理するため、親のタイマーからは呼ばれない。
async function terminateSurvivingHookProcessGroup(
  pid: number,
  graceMs = HOOK_TERMINATE_GRACE_MS,
): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 1) {
    debugLogger.warn(
      `Skipping reap of surviving hook ${pid}: not a safe integer greater than 1`,
    );
    return;
  }
  if (process.platform === 'win32') {
    // The surviving hook runs under a detached supervisor, so the parent's own
    // `terminateHookProcessTree` on the supervisor may miss it: the supervisor
    // can already have exited (leaving the shell reparented and out of its
    // tree), or its taskkill can fail. Without this branch nothing on Windows
    // ever reaps the hook's cmd.exe tree. See #11303.
    //
    // The liveness probe is the #6067 guard: taskkill has no process-group
    // equivalent, so it must not be fired at a pid that has already exited and
    // may have been recycled onto an unrelated application. The tri-state
    // classification (`probePidLiveness`) tells an unexpected errno (host
    // memory or handle pressure, libuv's UV_UNKNOWN catch-all) apart from a
    // provably gone pid: both skip the reap, but the unknown case leaves the
    // hook's cmd.exe tree running, so it warns in the debug log (requires
    // --debug) rather than vanishing without a trace. The alive/gone decision
    // is unchanged from the shared `isPidAlive` helper — alive is exactly
    // success or EPERM/EACCES, anything else still skips.
    //
    // 日本語
    // 生き残りフックは切り離された（detached）スーパーバイザーの下で動くため、親がスーパーバイザーに
    // 対して行う `terminateHookProcessTree` では取りこぼすことがある: スーパーバイザーが既に終了して
    // いる（シェルが別の親に付け替えられ、ツリーから外れる）か、その taskkill が失敗しうるため。
    // この分岐が無いと、Windows ではフックの cmd.exe ツリーを回収するものが何も無い。#11303 を参照。
    //
    // 生存確認は #6067 対策のガード: taskkill にはプロセスグループ相当の仕組みが無いので、既に終了して
    // 無関係なアプリに再利用されたかもしれない PID に向けて実行してはならない。3 値の分類
    // （`probePidLiveness`）により、想定外の errno（ホストのメモリやハンドルの逼迫、libuv の
    // UV_UNKNOWN という包括エラー）を「確実に消えた PID」と区別する。どちらも回収はスキップするが、
    // unknown の場合はフックの cmd.exe ツリーが動き続けるので、痕跡なく消えるのではなく
    // デバッグログに警告する（--debug が必要）。alive/gone の判定は共有ヘルパー `isPidAlive` と同じで、
    // alive は成功または EPERM/EACCES のときだけ、それ以外はスキップする。
    const probe = probePidLiveness(pid);
    if (probe.state === 'unknown') {
      debugLogger.warn(
        `Skipping reap of surviving hook ${pid}: liveness probe failed: ${probe.detail}`,
      );
    }
    if (probe.state !== 'alive') {
      return;
    }
    // `taskkillProcessTree` resolves false when execFile errors or when
    // taskkill exceeds WINDOWS_TASKKILL_TIMEOUT_MS — both reachable on a deep
    // tree or a locked-down System32. Dropping that boolean leaves the hook's
    // cmd.exe tree running with nothing else able to reap it, which is exactly
    // the leak this branch exists to close. Mirrors the fallback in
    // terminateWindowsHookProcessTree above.
    //
    // But taskkill also resolves false when the pid was ALREADY dead, and a
    // pid-based kill against a recycled pid is a collateral kill (the #6067
    // failure mode). Re-probe liveness before falling back so a dead pid is
    // never signalled directly. The re-probe shares the first probe's
    // tri-state classification: an unexpected errno still skips the fallback,
    // but warns in the debug log instead of vanishing silently.
    //
    // 日本語
    // `taskkillProcessTree` は execFile がエラーになったとき、または taskkill が
    // WINDOWS_TASKKILL_TIMEOUT_MS を超えたときに false で解決する。どちらも深いツリーや
    // 制限の厳しい System32 で起こりうる。その戻り値を捨てると、フックの cmd.exe ツリーが動き続け、
    // 他に回収できるものが無くなる。これはまさにこの分岐が塞ごうとしているリーク。上の
    // terminateWindowsHookProcessTree のフォールバックと同じ考え方。
    //
    // ただし taskkill は PID が「既に」終了していた場合にも false を返す。そして再利用された PID への
    // PID 指定の kill は巻き添えの kill になる（#6067 の失敗パターン）。そのためフォールバックの前に
    // 生存を再確認し、終了済み PID には決して直接シグナルを送らない。再確認も 1 回目と同じ 3 値分類を
    // 使う: 想定外の errno ではフォールバックをスキップするが、黙って消えずにデバッグログで警告する。
    if (await taskkillProcessTree(pid)) {
      return;
    }
    const reprobe = probePidLiveness(pid);
    if (reprobe.state === 'unknown') {
      debugLogger.warn(
        `Skipping SIGKILL fallback for surviving hook ${pid}: liveness re-probe failed: ${reprobe.detail}`,
      );
    }
    if (reprobe.state !== 'alive') {
      return;
    }
    try {
      process.kill(pid, 'SIGKILL');
    } catch (error) {
      // ESRCH means the pid is already gone; anything else (EPERM from an
      // elevated or AV-protected hook) is a refused kill that must not
      // vanish silently while the tree keeps running.
      // ESRCH は PID が既に消えていることを意味する。それ以外（管理者権限で動く、またはウイルス対策
      // ソフトに保護されたフックからの EPERM など）は kill の拒否であり、ツリーが動き続けている間に
      // 黙って握りつぶしてはならない。
      if (!isNoSuchProcessError(error)) {
        debugLogger.warn(
          `SIGKILL fallback failed for surviving hook ${pid}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    return;
  }

  await terminatePosixProcessGroup(pid, graceMs, (signal) => {
    try {
      process.kill(pid, signal);
    } catch {
      // The process already exited.
      // プロセスは既に終了している。
    }
  });
}

/**
 * A function hook receives its input by reference; a PreToolUse hook gets its
 * own copy so it can change the tool input only through its returned output.
 *
 * 日本語
 * function フックは入力を参照で受け取る。PreToolUse フックには専用のコピーを渡すので、
 * ツール入力を変更できるのは返した出力（updatedInput など）を通じてだけになる。
 * 【補足】structuredClone はディープコピー。【推測】コピーしないと、function フックが input.tool_input を
 * 直接書き換えて、出力の検証を経ずにツール引数をすり替えられてしまう（並列実行時は他のフックにも波及する）。
 */
function isolatedHookInput(
  eventName: HookEventName,
  input: HookInput,
): HookInput {
  return eventName === HookEventName.PreToolUse
    ? structuredClone(input)
    : input;
}

// 【補足】生き残りフック用に入力 JSON を一時ファイルへ書く（スーパーバイザーがこれを stdin として渡す）。
// flag 'wx' は「既に存在したら失敗」、mode 0o600 は所有者のみ読み書き可。入力には会話内容などが
// 含まれうるため、他ユーザーから読めないようにし、既存ファイルの乗っ取り（symlink 攻撃等）も防ぐ。
function createSurvivingHookInputFile(input: HookInput): string {
  const path = join(
    tmpdir(),
    `qwen-hook-input-${process.pid}-${randomUUID()}.json`,
  );
  writeFileSync(path, JSON.stringify(input), {
    encoding: 'utf8',
    flag: 'wx',
    mode: 0o600,
  });
  return path;
}

/**
 * Hook runner that executes command, HTTP, function, and prompt hooks
 * （command・HTTP・function・prompt の各フックを実行するフックランナー）
 *
 * 【補足】constructor の config は省略可能。省略時は prompt フック（LLM 呼び出しが必要）を
 * 実行できず、HTTP フックのプライベートネットワーク許可も既定値になる。
 */
export class HookRunner {
  private readonly httpRunner: HttpHookRunner;
  private readonly functionRunner: FunctionHookRunner;
  private readonly promptRunner: PromptHookRunner | null;
  private readonly asyncRegistry: AsyncHookRegistry;

  constructor(allowedHttpUrls?: string[], config?: Config) {
    this.httpRunner = new HttpHookRunner(
      allowedHttpUrls,
      config?.getAllowPrivateNetworkHooks(),
    );
    this.functionRunner = new FunctionHookRunner();
    this.promptRunner = config ? new PromptHookRunner(config) : null;
    this.asyncRegistry = new AsyncHookRegistry();
  }

  /**
   * Get the async hook registry
   * （非同期フックのレジストリを取得する。hookSystem.ts が保留中の非同期フックの参照や
   * セッション単位のクリアに使う）
   */
  getAsyncRegistry(): AsyncHookRegistry {
    return this.asyncRegistry;
  }

  /**
   * Update allowed HTTP URLs
   * （HTTP フックの送信先として許可する URL を更新する）
   */
  updateAllowedHttpUrls(allowedUrls: string[]): void {
    this.httpRunner.updateAllowedUrls(allowedUrls);
  }

  /**
   * Execute a single hook
   * @param hookConfig Hook configuration
   * @param eventName Event name
   * @param input Hook input
   * @param contextOrSignal Optional context (for function hooks) or AbortSignal
   *
   * 日本語
   * 単一のフックを実行する。
   * 各 @param の訳: hookConfig=フック設定、eventName=イベント名、input=フック入力、
   * contextOrSignal=任意のコンテキスト（function フック用）または中断シグナル（AbortSignal）。
   *
   * 【補足】このメソッドは決して例外を投げず、失敗も HookExecutionResult（success=false）として返す。
   * そのため呼び出し側の onHookEnd コールバックが必ず実行される。options はホスト型サーバー
   * （packages/cli/src/serve/managed-hook-runtime.ts）向けで、waitForProcessTree=true なら cgroup で
   * プロセスツリーを隔離し、子孫プロセスがすべて終わるまで完了扱いにしない。
   */
  async executeHook(
    hookConfig: HookConfig,
    eventName: HookEventName,
    input: HookInput,
    contextOrSignal?: FunctionHookContext | AbortSignal,
    options?: {
      waitForProcessTree?: true;
      cgroupRoot?: string;
      environment?: NodeJS.ProcessEnv;
      trackHttpRequest?: true;
      httpRequestSignal?: AbortSignal;
    },
  ): Promise<HookExecutionResult> {
    const startTime = Date.now();

    // Extract signal from context or use directly
    // コンテキストからシグナルを取り出すか、そのまま使う
    // 【補足】`'aborted' in x` で AbortSignal かどうかを実行時に判別している（in 演算子による型の絞り込み）。
    const signal =
      contextOrSignal && 'aborted' in contextOrSignal
        ? contextOrSignal
        : contextOrSignal?.signal;

    // Check if already aborted before starting
    // 開始前に既に中断されていないか確認する
    if (signal?.aborted) {
      const hookId = this.getHookId(hookConfig);
      return {
        hookConfig,
        eventName,
        success: false,
        outcome: 'cancelled',
        error: new Error(`Hook execution cancelled (aborted): ${hookId}`),
        duration: 0,
      };
    }

    try {
      // Check if this is an async command hook
      // 非同期の command フックかどうかを確認する
      if (this.isAsyncHook(hookConfig)) {
        // Awaited so a rejection lands in the catch below: executeHook never
        // throws, and the caller's onHookEnd always runs.
        // await しているので reject は下の catch に入る。executeHook は決して例外を投げず、
        // 呼び出し側の onHookEnd が必ず実行される。
        // 【補足】`return promise` だけだと try/catch を素通りして reject が呼び出し側に伝わる。
        // `return await` にすることでこの try ブロック内で reject を捕捉できる（JS 特有の注意点）。
        return await this.executeAsyncHook(
          hookConfig as CommandHookConfig,
          eventName,
          input,
          signal,
        );
      }

      // Route to appropriate runner based on hook type
      // フック種別に応じて適切なランナーへ振り分ける
      switch (hookConfig.type) {
        case HookType.Command:
          return await this.executeCommandHook(
            hookConfig,
            eventName,
            input,
            startTime,
            signal,
            options,
          );
        case HookType.Http:
          return await this.httpRunner.execute(
            hookConfig,
            eventName,
            input,
            signal,
            options?.trackHttpRequest,
            options?.httpRequestSignal,
          );
        case HookType.Function: {
          // Function hooks accept context, not just signal
          // function フックはシグナルだけでなくコンテキスト（会話履歴や toolUseID）も受け取る
          const functionContext =
            contextOrSignal && !('aborted' in contextOrSignal)
              ? contextOrSignal
              : { signal };
          return await this.functionRunner.execute(
            hookConfig,
            eventName,
            input,
            functionContext,
          );
        }
        case HookType.Prompt: {
          // Prompt hooks require Config for LLM access
          // prompt フックは LLM にアクセスするため Config が必要
          if (!this.promptRunner) {
            throw new Error(
              'Prompt hook requires Config to be provided to HookRunner',
            );
          }
          return await this.promptRunner.execute(
            hookConfig as PromptHookConfig,
            eventName,
            input,
            signal,
          );
        }
        default:
          throw new Error(
            `Unknown hook type: ${(hookConfig as HookConfig).type}`,
          );
      }
    } catch (error) {
      // 【補足】どの種別で例外が起きても「非ブロッキングエラー」に変換する。フックの不具合で
      // エージェント本体の処理（ツール実行など）が止まらないようにするための設計。
      const duration = Date.now() - startTime;
      const hookId = this.getHookId(hookConfig);
      const errorMessage = `Hook execution failed for event '${eventName}' (hook: ${hookId}): ${error}`;
      debugLogger.warn(`Hook execution error (non-fatal): ${errorMessage}`);

      return {
        hookConfig,
        eventName,
        success: false,
        outcome: 'non_blocking_error',
        error: error instanceof Error ? error : new Error(errorMessage),
        duration,
      };
    }
  }

  /**
   * Check if a hook should be executed asynchronously
   * （フックを非同期で実行すべきか確認する。対象は async: true の command フックのみ）
   */
  private isAsyncHook(hookConfig: HookConfig): boolean {
    return hookConfig.type === HookType.Command && hookConfig.async === true;
  }

  /**
   * Get a unique identifier for a hook
   * （フックの一意な識別子を取得する。ログやエラーメッセージ用）
   */
  private getHookId(hookConfig: HookConfig): string {
    if (hookConfig.name) {
      return hookConfig.name;
    }
    switch (hookConfig.type) {
      case HookType.Command:
        return hookConfig.command || 'unknown-command';
      case HookType.Http:
        return hookConfig.url || 'unknown-url';
      case HookType.Function:
        return hookConfig.id || 'unknown-function';
      case HookType.Prompt:
        return 'prompt-hook';
      default:
        return 'unknown';
    }
  }

  /**
   * Get shell configuration for a hook, respecting hookConfig.shell override
   * （hookConfig.shell による上書きを尊重して、フック用のシェル設定を取得する）
   */
  private getShellConfigForHook(
    hookConfig: CommandHookConfig,
  ): ShellConfiguration {
    const globalConfig = getShellConfiguration();

    // If hook specifies a shell, use it
    // フックがシェルを指定していればそれを使う
    if (hookConfig.shell) {
      const shellType: ShellType =
        hookConfig.shell === 'powershell' ? 'powershell' : 'bash';

      // Return configuration for the specified shell type
      // 指定されたシェル種別の設定を返す
      if (shellType === 'powershell') {
        return {
          shell: 'powershell',
          executable: 'powershell',
          argsPrefix: ['-Command'],
        };
      }

      // For bash, use global config's executable path or fallback
      // bash の場合はグローバル設定の実行ファイルパスを使い、無ければ 'bash' にフォールバックする
      return {
        shell: 'bash',
        executable:
          globalConfig.shell === 'bash' ? globalConfig.executable : 'bash',
        argsPrefix: ['-c'],
      };
    }

    // Use global configuration
    // グローバル設定（OS 既定のシェル: POSIX は bash、Windows は cmd.exe 等）を使う
    return globalConfig;
  }

  /**
   * Execute a command hook asynchronously (non-blocking)
   * （command フックを非同期（ノンブロッキング）で実行する）
   *
   * 【補足】フックの完了を待たずに即座に success を返す（output は continue: true）。そのため
   * 非同期フックはツール実行のブロックなどの判断には関与できない。結果は AsyncHookRegistry に
   * 記録され、hookSystem.ts から保留中フックとして参照される。同時実行数に上限があり、
   * 超えた場合は非ブロッキングエラーとして拒否する。
   */
  private async executeAsyncHook(
    hookConfig: CommandHookConfig,
    eventName: HookEventName,
    input: HookInput,
    signal?: AbortSignal,
  ): Promise<HookExecutionResult> {
    const hookId = generateHookId();
    const hookName = hookConfig.name || hookConfig.command || 'async-hook';

    // Check concurrency limit before registering
    // 登録前に同時実行数の上限を確認する
    if (!this.asyncRegistry.canAcceptMore()) {
      debugLogger.warn(
        `Async hook rejected due to concurrency limit: ${hookName}`,
      );
      return {
        hookConfig,
        eventName,
        success: false,
        outcome: 'non_blocking_error',
        duration: 0,
        isAsync: true,
        error: new Error(
          'Async hook rejected: too many concurrent async hooks running',
        ),
        output: { continue: true }, // Non-blocking, continue execution （ノンブロッキングなので処理は続行）
      };
    }

    // Register in async registry
    // 非同期レジストリに登録する
    const registeredId = this.asyncRegistry.register({
      hookId,
      hookName,
      hookEvent: eventName,
      sessionId: input.session_id,
      startTime: Date.now(),
      timeout: resolveCommandHookTimeoutMs(hookConfig.timeout, hookName),
      stdout: '',
      stderr: '',
    });

    // Double-check registration succeeded (race condition protection)
    // 登録が成功したか再確認する（競合状態（race condition）対策）
    if (!registeredId) {
      debugLogger.warn(
        `Async hook registration failed due to concurrency limit: ${hookName}`,
      );
      return {
        hookConfig,
        eventName,
        success: false,
        outcome: 'non_blocking_error',
        duration: 0,
        isAsync: true,
        error: new Error(
          'Async hook rejected: too many concurrent async hooks running',
        ),
        output: { continue: true },
      };
    }

    // Execute in background with proper error handling
    // 適切なエラー処理付きでバックグラウンド実行する
    // 【補足】Promise を await せずに走らせる（fire-and-forget）。holdTurnResourcesFor
    // （skills/turn-skill-snapshot.ts）は、この Promise が終わるまでターンに紐づくリソース
    // （スキルのスナップショット等）を解放しないようにする。未処理の reject を防ぐため .catch() を付けている。
    holdTurnResourcesFor(
      this.executeCommandHookInBackground(
        hookConfig,
        eventName,
        input,
        hookId,
        signal,
      ),
    ).catch((error) => {
      // This catch handles any unexpected errors that escape the try-catch in executeCommandHookInBackground
      // この catch は executeCommandHookInBackground の try-catch をすり抜けた想定外のエラーを処理する
      debugLogger.error(
        `Unexpected error in async hook background execution: ${hookId} (${hookName}): ${error instanceof Error ? error.message : String(error)}`,
      );
      // Ensure the hook is marked as failed in the registry
      // レジストリ上でフックが確実に失敗扱いになるようにする
      try {
        this.asyncRegistry.fail(
          hookId,
          error instanceof Error
            ? error
            : new Error(`Unexpected error: ${String(error)}`),
        );
      } catch (registryError) {
        // Registry operation failed, log but don't throw
        // レジストリ操作に失敗した。ログには出すが例外は投げない
        debugLogger.error(
          `Failed to update async registry for hook ${hookId}: ${registryError}`,
        );
      }
    });

    // Return immediately with success
    // 成功として即座に返す
    debugLogger.debug(`Started async hook: ${hookId} (${hookName})`);
    return {
      hookConfig,
      eventName,
      success: true,
      outcome: 'success',
      duration: 0,
      isAsync: true,
      output: { continue: true },
    };
  }

  /**
   * Execute a command hook in the background
   * （command フックをバックグラウンドで実行し、結果を AsyncHookRegistry に反映する）
   */
  private async executeCommandHookInBackground(
    hookConfig: CommandHookConfig,
    eventName: HookEventName,
    input: HookInput,
    hookId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const hookName = hookConfig.name || hookConfig.command || 'async-hook';

    try {
      debugLogger.debug(`Executing async hook in background: ${hookId}`);

      const result = await this.executeCommandHook(
        hookConfig,
        eventName,
        input,
        Date.now(),
        signal,
      );

      // Update registry with result
      // 結果でレジストリを更新する
      if (result.success) {
        this.asyncRegistry.updateOutput(hookId, result.stdout, result.stderr);
        this.asyncRegistry.complete(hookId, result.output);
        debugLogger.debug(
          `Async hook completed successfully: ${hookId} (${hookName})`,
        );
      } else {
        const error = result.error || new Error('Unknown error');
        this.asyncRegistry.fail(hookId, error);
        debugLogger.warn(
          `Async hook failed: ${hookId} (${hookName}): ${error.message}`,
        );
      }
    } catch (error) {
      const errorObj =
        error instanceof Error ? error : new Error(String(error));
      this.asyncRegistry.fail(hookId, errorObj);
      debugLogger.error(
        `Async hook threw exception: ${hookId} (${hookName}): ${errorObj.message}`,
      );
      // Re-throw to be caught by the .catch() in executeAsyncHook
      // executeAsyncHook の .catch() で捕捉されるよう再送出する
      throw error;
    }
  }

  /**
   * Execute multiple hooks in parallel
   * @param context Optional function hook context (messages, toolUseID) （任意の function フック用コンテキスト（会話履歴、toolUseID））
   *
   * 【補足】複数のフックを並列実行する。全フックを同時に開始し、Promise.all で全完了を待つ
   * （executeHook は例外を投げないので、1 つの失敗で全体が reject されることはない）。
   * 結果配列の順序は hookConfigs の順序と一致する（完了順ではない）。
   * hookEventHandler.ts の executeHooks() から、sequential でない場合に呼ばれる。
   */
  async executeHooksParallel(
    hookConfigs: HookConfig[],
    eventName: HookEventName,
    input: HookInput,
    onHookStart?: (config: HookConfig, index: number) => void,
    onHookEnd?: (
      config: HookConfig,
      result: HookExecutionResult,
      index: number,
    ) => void,
    signal?: AbortSignal,
    context?: FunctionHookContext,
  ): Promise<HookExecutionResult[]> {
    const promises = hookConfigs.map(async (config, index) => {
      onHookStart?.(config, index);
      const result = await this.executeHook(
        config,
        eventName,
        isolatedHookInput(eventName, input),
        { ...context, signal },
      );
      onHookEnd?.(config, result, index);
      return result;
    });

    return Promise.all(promises);
  }

  /**
   * Execute multiple hooks sequentially
   * @param context Optional function hook context (messages, toolUseID) （任意の function フック用コンテキスト（会話履歴、toolUseID））
   *
   * 【補足】複数のフックを 1 つずつ順番に実行する。前のフックが成功して出力を返した場合、
   * applyHookOutputToInput（hook-sequential-input.ts）でその出力（例: PreToolUse の updatedInput）を
   * 次のフックの入力に反映する。中断シグナルが立ったら残りのフックは実行しない（結果配列も短くなる）。
   */
  async executeHooksSequential(
    hookConfigs: HookConfig[],
    eventName: HookEventName,
    input: HookInput,
    onHookStart?: (config: HookConfig, index: number) => void,
    onHookEnd?: (
      config: HookConfig,
      result: HookExecutionResult,
      index: number,
    ) => void,
    signal?: AbortSignal,
    context?: FunctionHookContext,
  ): Promise<HookExecutionResult[]> {
    const results: HookExecutionResult[] = [];
    let currentInput = input;

    for (let i = 0; i < hookConfigs.length; i++) {
      // Check if aborted before each hook
      // 各フックの前に中断されていないか確認する
      if (signal?.aborted) {
        break;
      }
      const config = hookConfigs[i];
      onHookStart?.(config, i);
      const result = await this.executeHook(
        config,
        eventName,
        isolatedHookInput(eventName, currentInput),
        { ...context, signal },
      );
      onHookEnd?.(config, result, i);
      results.push(result);

      // If the hook succeeded and has output, use it to modify the input for the next hook
      // フックが成功して出力があれば、それを使って次のフックへの入力を変更する
      if (result.success && result.output) {
        currentInput = applyHookOutputToInput(
          currentInput,
          result.output,
          eventName,
        );
      }
    }

    return results;
  }

  /**
   * Execute a command hook
   * @param hookConfig Hook configuration
   * @param eventName Event name
   * @param input Hook input
   * @param startTime Start time for duration calculation
   * @param signal Optional AbortSignal to cancel hook execution
   *
   * 日本語
   * command フックを実行する。
   * 各 @param の訳: hookConfig=フック設定、eventName=イベント名、input=フック入力、
   * startTime=所要時間計算用の開始時刻、signal=フック実行をキャンセルするための任意の AbortSignal。
   *
   * 【補足】処理の全体像:
   * 1. シェル・コマンド文字列・環境変数を組み立てる（commandInvocation）。
   * 2. 起動方式を 3 通りから選ぶ:
   *    a) 生き残りフック（MessageDisplay / StopFailure / SessionDelete）: detached なスーパーバイザー
   *       （SURVIVING_HOOK_SUPERVISOR_SOURCE）経由で起動。タイムアウトもスーパーバイザー側が管理。
   *    b) waitForProcessTree（ホスト型）: cgroup（HookCommandCgroup）内で起動し子孫まで追跡。
   *    c) 通常: シェルを detached（POSIX ではプロセスグループのリーダー）で起動。
   * 3. 入力 JSON を stdin に書き、stdout/stderr を最大 1MB まで収集する。
   * 4. 'close' で終了コードから結果を作る（commandResult）。タイムアウト/中断時はプロセスツリーを
   *    終了させてから cancelled / timeout の結果を返す。
   * new Promise((resolve) => ...) でコールバック型のイベント API を Promise に変換しており、
   * settled フラグと finish() で resolve が 1 回しか呼ばれないことを保証している。
   */
  private async executeCommandHook(
    hookConfig: CommandHookConfig,
    eventName: HookEventName,
    input: HookInput,
    startTime: number,
    signal?: AbortSignal,
    options?: {
      waitForProcessTree?: true;
      cgroupRoot?: string;
      environment?: NodeJS.ProcessEnv;
      trackHttpRequest?: true;
    },
  ): Promise<HookExecutionResult> {
    const timeout = resolveCommandHookTimeoutMs(
      hookConfig.timeout,
      hookConfig.name || hookConfig.command,
    );

    return new Promise((resolve) => {
      if (!hookConfig.command) {
        const errorMessage = 'Command hook missing command';
        debugLogger.warn(
          `Hook configuration error (non-fatal): ${errorMessage}`,
        );
        resolve({
          hookConfig,
          eventName,
          success: false,
          error: new Error(errorMessage),
          duration: Date.now() - startTime,
        });
        return;
      }

      // 【補足】実行状態を保持するローカル変数群（以下のクロージャーから共有される）。
      // resolveChildClosed / resolveSupervisorStarted は Promise の resolve 関数を外に取り出したもので、
      // 'close' イベントやスーパーバイザーの pid 通知を他の非同期処理から待てるようにしている。
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let aborted = false;
      let settled = false;
      let terminationPromise: Promise<void> | undefined;
      let childClosed = false;
      let processTreeDrained = false;
      let survivingHookPid: number | undefined;
      let survivingHookOutcome:
        | 'completed'
        | 'timed_out'
        | 'terminated'
        | 'failed'
        | undefined;
      let supervisorStatusBuffer = '';
      let resolveChildClosed: () => void;
      const childClosedPromise = new Promise<void>((resolve) => {
        resolveChildClosed = resolve;
      });
      let resolveSupervisorStarted = () => {};
      const supervisorStartedPromise = new Promise<void>((resolve) => {
        resolveSupervisorStarted = resolve;
      });

      // 【補足】スーパーバイザーから fd 3 で届く状態行を解釈する。`pid:<数値>` で本体フックの PID を、
      // `outcome:<completed|timed_out|terminated|failed>` で最終結果を受け取る。
      // consumeSupervisorStatus はデータが行の途中で分割されて届いても良いよう、改行までバッファする。
      const consumeSupervisorStatusLine = (line: string) => {
        if (line.startsWith('pid:')) {
          const pid = Number(line.slice('pid:'.length));
          if (Number.isSafeInteger(pid) && pid > 0) {
            survivingHookPid = pid;
            resolveSupervisorStarted();
          }
          return;
        }
        if (!line.startsWith('outcome:')) {
          return;
        }
        const outcome = line.slice('outcome:'.length);
        switch (outcome) {
          case 'completed':
          case 'timed_out':
          case 'terminated':
          case 'failed':
            survivingHookOutcome = outcome;
            break;
          default:
            break;
        }
      };

      const consumeSupervisorStatus = (data: Buffer) => {
        supervisorStatusBuffer += data.toString();
        let newlineIndex = supervisorStatusBuffer.indexOf('\n');
        while (newlineIndex !== -1) {
          consumeSupervisorStatusLine(
            supervisorStatusBuffer.slice(0, newlineIndex),
          );
          supervisorStatusBuffer = supervisorStatusBuffer.slice(
            newlineIndex + 1,
          );
          newlineIndex = supervisorStatusBuffer.indexOf('\n');
        }
      };

      const { shellConfig, command, env } = this.commandInvocation(
        hookConfig,
        input,
        options?.environment,
      );

      // 【補足】waitForProcessTree 指定時は cgroup を作ってフックを隔離する。作成できない環境
      // （cgroup v2 非対応など）では実行せず HookCommandIsolationUnavailableError を返す（隔離を保証できないため）。
      let processUnit: HookCommandCgroup | undefined;
      if (options?.waitForProcessTree) {
        try {
          processUnit = HookCommandCgroup.create(options.cgroupRoot);
        } catch {
          resolve({
            hookConfig,
            eventName,
            success: false,
            outcome: 'non_blocking_error',
            error: new HookCommandIsolationUnavailableError(),
            processTreeDrained: true,
            duration: Date.now() - startTime,
          });
          return;
        }
      }
      let isolationUnavailable = false;

      // 【補足】親（CLI 本体）の終了後も完了させるべきイベントかどうか。該当イベントはスーパーバイザー方式で
      // 起動し、親が先に終了してもフックが途中で殺されないようにする。【推測】MessageDisplay は投げっぱなしで
      // 頻繁に発火し、StopFailure / SessionDelete は終了間際に発火するため対象になっている。
      const survivesParentExit =
        !options?.waitForProcessTree &&
        (eventName === HookEventName.MessageDisplay ||
          eventName === HookEventName.StopFailure ||
          eventName === HookEventName.SessionDelete);
      let parentIndependentInputPath: string | undefined;
      let child: ChildProcess;
      if (survivesParentExit) {
        parentIndependentInputPath = createSurvivingHookInputFile(input);
        // 【補足】スーパーバイザー自身の起動では NODE_OPTIONS を外し（【推測】ユーザー設定の --require 等の影響を
        // 避けるため）、元の値は引数で渡してフック本体の起動時に復元させる。
        // stdio の 4 番目（fd 3）を 'pipe' にして状態通知用のチャネルにしている。
        // unref() により、このプロセスやストリームが親のイベントループの終了を妨げないようにする。
        const supervisorEnv = { ...env };
        delete supervisorEnv['NODE_OPTIONS'];
        try {
          child = spawn(
            getJsInterpreterCommand(import.meta.url).command,
            [
              '--input-type=commonjs',
              '--eval',
              SURVIVING_HOOK_SUPERVISOR_SOURCE,
              parentIndependentInputPath,
              String(timeout),
              String(HOOK_TERMINATE_GRACE_MS),
              shellConfig.executable,
              JSON.stringify([...shellConfig.argsPrefix, command]),
              JSON.stringify(env['NODE_OPTIONS'] ?? null),
            ],
            {
              env: supervisorEnv,
              cwd: input.cwd,
              stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
              shell: false,
              detached: true,
            },
          );
          const statusStream = child.stdio?.[3] as
            | (NodeJS.ReadableStream & { unref?: () => void })
            | null
            | undefined;
          if (statusStream) {
            statusStream.on('data', consumeSupervisorStatus);
            statusStream.on('error', resolveSupervisorStarted);
            statusStream.unref?.();
          } else {
            resolveSupervisorStarted();
          }
          child.unref();
        } catch (error) {
          rmSync(parentIndependentInputPath, { force: true });
          throw error;
        }
      } else {
        resolveSupervisorStarted();
        const launch = processUnit?.launch(
          shellConfig.executable,
          [...shellConfig.argsPrefix, command],
          env,
          { reapOnParentExit: true },
        );
        child = spawn(
          launch?.executable ?? shellConfig.executable,
          launch?.args ?? [...shellConfig.argsPrefix, command],
          {
            env: launch?.env ?? env,
            cwd: input.cwd,
            stdio: processUnit
              ? ['pipe', 'pipe', 'pipe', 'pipe']
              : ['pipe', 'pipe', 'pipe'],
            shell: false,
            // Own a process group for legacy cancellation.
            // 従来方式のキャンセル（プロセスグループへのシグナル）のため、独自のプロセスグループを持たせる。
            detached: process.platform !== 'win32',
            // Give the child a windowless console, so a hook command that hides
            // its own window cannot minimize the terminal hosting the session.
            // 子にウィンドウの無いコンソールを与え、自分のウィンドウを隠すフックコマンドが
            // セッションを表示しているターミナルを最小化してしまわないようにする。
            windowsHide: process.platform === 'win32',
          },
        );
        if (processUnit) {
          let status = '';
          child.stdio[3]?.on('data', (data: Buffer) => {
            status += data.toString();
            isolationUnavailable = status.includes('unavailable\n');
          });
          activeHookCgroups.set(child, processUnit);
        }
      }
      if (!survivesParentExit) {
        registerActivePosixHookProcess(child);
      }

      let abortListenerAttached = false;
      let timeoutHandle: NodeJS.Timeout | undefined;

      // 【補足】完了時の後始末: タイマー解除、一時入力ファイル削除、プロセス追跡の解除、
      // 空になった cgroup の削除、abort リスナーの解除（リスナーを残すとメモリリークの原因になる）。
      const cleanup = () => {
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
        }
        if (parentIndependentInputPath) {
          rmSync(parentIndependentInputPath, { force: true });
          parentIndependentInputPath = undefined;
        }
        if (
          !survivesParentExit &&
          (!options?.waitForProcessTree || processTreeDrained)
        ) {
          unregisterActivePosixHookProcess(child);
        }
        if (processTreeDrained) {
          try {
            processUnit?.remove();
          } catch {
            debugLogger.warn('Failed to remove an empty hook cgroup');
          }
        }
        if (child.pid) {
          try {
            processUnit?.removeReaper(child.pid);
          } catch {
            // The launcher may still be resident; the worker-start sweep
            // owns the leftover sibling unit.
            // ランチャーがまだ常駐しているかもしれない。残った兄弟ユニットは、ワーカー起動時の
            // 一掃処理（sweep）が責任を持って片付ける。
          }
        }
        if (signal && abortListenerAttached) {
          signal.removeEventListener('abort', abortHandler);
          abortListenerAttached = false;
        }
      };

      // 【補足】結果の確定は必ずここを通る。settled により二重 resolve（close と error の両方が来る等）を防ぐ。
      const finish = (result: HookExecutionResult) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(
          options?.waitForProcessTree
            ? { ...result, processTreeDrained }
            : result,
        );
      };

      // 【補足】タイムアウト/中断時の完了処理: プロセスツリーの終了を待ち、さらに 'close' を最大
      // HOOK_CHILD_CLOSE_WAIT_MS 待つ。それでも閉じなければストリームを破棄して強制的に切り離す
      // （孫プロセスがパイプを握ったままだと 'close' が永遠に来ないため）。
      const finishCancellation = async () => {
        try {
          await terminationPromise;
        } catch (error) {
          debugLogger.warn(
            `Unexpected hook process tree cleanup failure: ${error instanceof Error ? error.message : String(error)}`,
          );
        }

        if (!childClosed) {
          await new Promise<void>((resolve) => {
            const closeWaitHandle = setTimeout(
              resolve,
              HOOK_CHILD_CLOSE_WAIT_MS,
            );
            void childClosedPromise.then(() => {
              clearTimeout(closeWaitHandle);
              resolve();
            });
          });
        }

        if (!childClosed) {
          debugLogger.debug(
            `Hook process ${child.pid ?? 'unknown'} did not close within ${HOOK_CHILD_CLOSE_WAIT_MS}ms after cancellation; destroying streams`,
          );
          child.stdin?.destroy();
          child.stdout?.destroy();
          child.stderr?.destroy();
        }

        if (processUnit) {
          processTreeDrained =
            childClosed &&
            (await processUnit.waitForEmpty(HOOK_CHILD_CLOSE_WAIT_MS));
        }
        const duration = Date.now() - startTime;
        finish({
          hookConfig,
          eventName,
          success: false,
          outcome: aborted ? 'cancelled' : 'timeout',
          error: new Error(
            aborted
              ? 'Hook execution cancelled (aborted)'
              : `Hook timed out after ${timeout / 1000}s`,
          ),
          stdout,
          stderr,
          duration,
        });
      };

      // 【補足】終了処理を 1 回だけ開始する（terminationPromise で多重起動を防ぐ）。
      // cgroup 方式なら cgroup ごと終了、それ以外は terminateHookProcessTree。生き残りフックでは
      // スーパーバイザーと、通知された本体フック PID の両方を並行して終了させる。
      const startTermination = () => {
        if (!terminationPromise) {
          const childTermination = processUnit
            ? (async () => {
                // A launcher neither the unit nor its reaper sibling covers
                // yet cannot be stopped by the unit's signals; stop it
                // before it can join and spawn. Once covered, it must
                // survive the SIGTERM sweep so its parent-death reaper
                // covers a worker death during the grace period.
                //
                // 日本語
                // ユニット（cgroup）にもその回収役の兄弟プロセスにもまだ含まれていないランチャーは、
                // ユニットのシグナルでは止められないので、cgroup に参加して子を生成する前に止める。
                // 含まれた後は、猶予期間中にワーカーが死んでも親死亡時の回収役（reaper）が
                // カバーできるよう、SIGTERM の一斉送信を生き延びなければならない。
                if (!child.pid || !processUnit.covers(child.pid)) {
                  killDirectChild(child, 'SIGKILL');
                }
                await processUnit.terminate(HOOK_TERMINATE_GRACE_MS);
                killDirectChild(child, 'SIGKILL');
              })()
            : terminateHookProcessTree(
                child,
                survivesParentExit
                  ? SURVIVING_HOOK_SUPERVISOR_GRACE_MS
                  : HOOK_TERMINATE_GRACE_MS,
              );
          terminationPromise = survivesParentExit
            ? Promise.all([
                childTermination,
                (async () => {
                  await supervisorStartedPromise;
                  if (survivingHookPid) {
                    await terminateSurvivingHookProcessGroup(survivingHookPid);
                  }
                })(),
              ]).then(() => undefined)
            : childTermination;
          void finishCancellation();
        }
      };

      if (!survivesParentExit) {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          startTermination();
        }, timeout);
      }

      // Set up abort handler
      // 中断ハンドラーを設定する
      // 【補足】ユーザーの Ctrl+C などで AbortSignal が発火したら、タイマーを止めて終了処理に入る。
      // 既に中断済みなら即座に呼び、そうでなければ { once: true } で 1 回だけのリスナーを登録する。
      const abortHandler = () => {
        aborted = true;
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
        }
        startTermination();
      };

      if (signal) {
        if (signal.aborted) {
          abortHandler();
        } else {
          signal.addEventListener('abort', abortHandler, { once: true });
          abortListenerAttached = true;
        }
      }

      // Send input to stdin
      // 入力を stdin に送る
      // 【補足】生き残りフックでは stdin が 'ignore'（入力は一時ファイル経由）なので child.stdin は null。
      if (child.stdin) {
        child.stdin.on('error', (err: NodeJS.ErrnoException) => {
          // Ignore EPIPE errors which happen when the child process closes stdin early
          // 子プロセスが stdin を早く閉じたときに起きる EPIPE エラーは無視する
          if (err.code !== 'EPIPE') {
            debugLogger.debug(`Hook stdin error: ${err}`);
          }
        });

        // Wrap write operations in try-catch to handle synchronous EPIPE errors
        // that occur when the child process exits before we finish writing
        // 書き込み完了前に子プロセスが終了したときに同期的に起きる EPIPE エラーに対処するため、
        // 書き込み操作を try-catch で囲む
        try {
          child.stdin.write(JSON.stringify(input));
          child.stdin.end();
        } catch (err) {
          // Ignore EPIPE errors which happen when the child process closes stdin early
          // 子プロセスが stdin を早く閉じたときに起きる EPIPE エラーは無視する
          if (err instanceof Error && 'code' in err && err.code !== 'EPIPE') {
            debugLogger.debug(`Hook stdin write error: ${err}`);
          }
        }
      }

      // Collect stdout
      // stdout を収集する（MAX_OUTPUT_LENGTH を超えた分は切り捨てる）
      // 【補足】data.slice はバイト単位、stdout.length は文字（UTF-16 コード単位）単位なので、
      // マルチバイト文字を含む場合の上限は厳密な 1MB ではなく概算になる。
      child.stdout?.on('data', (data: Buffer) => {
        if (stdout.length < MAX_OUTPUT_LENGTH) {
          const remaining = MAX_OUTPUT_LENGTH - stdout.length;
          stdout += data.slice(0, remaining).toString();
          if (data.length > remaining) {
            debugLogger.warn(
              `Hook stdout exceeded max length (${MAX_OUTPUT_LENGTH} bytes), truncating`,
            );
          }
        }
      });

      // Collect stderr
      // stderr を収集する（同様に上限で切り捨て）
      child.stderr?.on('data', (data: Buffer) => {
        if (stderr.length < MAX_OUTPUT_LENGTH) {
          const remaining = MAX_OUTPUT_LENGTH - stderr.length;
          stderr += data.slice(0, remaining).toString();
          if (data.length > remaining) {
            debugLogger.warn(
              `Hook stderr exceeded max length (${MAX_OUTPUT_LENGTH} bytes), truncating`,
            );
          }
        }
      });

      // Handle process exit
      // プロセス終了を処理する
      // 【補足】'close' は stdio ストリームがすべて閉じた後に来る（'exit' より後）。中断/タイムアウト時は
      // finishCancellation 側で結果を作るのでここでは何もしない。cgroup 方式では子孫プロセスが
      // 全滅するまで待ち、時間内に空にならなければタイムアウト扱いで終了処理に入る。
      child.on('close', async (exitCode) => {
        childClosed = true;
        resolveChildClosed();
        resolveSupervisorStarted();
        if (settled || aborted || timedOut) {
          return;
        }
        if (processUnit) {
          processTreeDrained = await processUnit.waitForEmpty(
            Math.max(0, timeout - (Date.now() - startTime)),
            () => aborted || timedOut,
          );
          if (aborted || timedOut) return;
          if (!processTreeDrained) {
            timedOut = true;
            startTermination();
            return;
          }
        }
        const duration = Date.now() - startTime;

        if (isolationUnavailable) {
          finish({
            hookConfig,
            eventName,
            success: false,
            outcome: 'non_blocking_error',
            error: new HookCommandIsolationUnavailableError(),
            duration,
          });
          return;
        }

        if (survivesParentExit && survivingHookOutcome === 'timed_out') {
          timedOut = true;
          finish({
            hookConfig,
            eventName,
            success: false,
            outcome: 'timeout',
            error: new Error(`Hook timed out after ${timeout / 1000}s`),
            stdout,
            stderr,
            duration,
          });
          return;
        }

        finish(
          this.commandResult(
            hookConfig,
            eventName,
            stdout,
            stderr,
            exitCode,
            duration,
          ),
        );
      });

      // Handle process errors
      // プロセスのエラー（起動失敗など）を処理する
      child.on('error', (error) => {
        if (options?.waitForProcessTree && !child.pid)
          processTreeDrained = true;
        if (aborted || timedOut) {
          return;
        }
        const duration = Date.now() - startTime;

        finish({
          hookConfig,
          eventName,
          success: false,
          outcome: 'non_blocking_error',
          error,
          stdout,
          stderr,
          duration,
        });
      });
    });
  }

  // 【補足】command フックの起動に必要な 3 点（シェル設定・展開済みコマンド・環境変数）を作る。
  // public なのは packages/cli/src/serve/managed-extension-hook.ts からも再利用されるため。
  // 環境変数はスプレッドの後勝ちで合成され、優先度は 「hookConfig.env > シェル文脈の変数 >
  // *_PROJECT_DIR > 親プロセスの環境（機密除去済み）」の順。*_PROJECT_DIR は Gemini CLI / Claude Code
  // 向けのフックスクリプトとの互換用に 3 種類とも設定している。
  commandInvocation(
    hookConfig: CommandHookConfig,
    input: HookInput,
    environment?: NodeJS.ProcessEnv,
  ) {
    const shellConfig = this.getShellConfigForHook(hookConfig);
    return {
      shellConfig,
      command: this.expandCommand(hookConfig.command, input, shellConfig.shell),
      env: {
        // Hook commands are child processes launched on the agent's behalf,
        // so they must not inherit Qwen-internal daemon secrets.
        // フックコマンドはエージェントの代わりに起動される子プロセスなので、
        // Qwen 内部のデーモン用シークレットを継承してはならない。
        ...sanitizeChildEnv(environment ?? process.env),
        GEMINI_PROJECT_DIR: input.cwd,
        CLAUDE_PROJECT_DIR: input.cwd,
        QWEN_PROJECT_DIR: input.cwd,
        ...getShellContextEnvVars(),
        ...hookConfig.env,
      } as NodeJS.ProcessEnv,
    };
  }

  // 【補足】command フックの終了コードと出力から HookExecutionResult を組み立てる
  // （managed-extension-hook.ts からも再利用されるため public）。解釈ルール:
  // 1. 終了コード 2 = ブロッキングエラー。stdout は無視し stderr を解釈対象にする。
  // 2. それ以外は stdout（空なら stderr）を解釈対象にする。
  // 3. JSON オブジェクト（二重エンコードされた JSON 文字列も可）なら構造化出力 HookOutput として採用。
  // 4. `{` で始まるのに JSON として壊れている出力は非ブロッキングエラー（モデルには何も渡さない）。
  // 5. それ以外はプレーンテキストとして convertPlainTextToHookOutput で変換。
  // 6. Stop / SubagentStop / PreCompact の終了コード 2 は、decision が block/deny でなければ 'deny' にする。
  // exitCode が null（シグナルで殺された）の場合は失敗扱いで exitCode=-1 とする。
  commandResult(
    hookConfig: CommandHookConfig,
    eventName: HookEventName,
    stdout: string,
    stderr: string,
    exitCode: number | null,
    duration: number,
  ): HookExecutionResult {
    // Parse output
    // Exit code 2 is a blocking error - ignore stdout, use stderr only
    // 出力を解析する。終了コード 2 はブロッキングエラー: stdout は無視して stderr だけを使う
    let output: HookOutput | undefined;
    const isBlockingError = exitCode === 2;

    // For exit code 2, only use stderr (ignore stdout)
    // 終了コード 2 の場合は stderr のみを使う（stdout は無視）
    const stdoutText = stdout.trim();
    const textToParse = isBlockingError
      ? stderr.trim()
      : stdoutText || stderr.trim();
    // Only stdout is promoted as plain-text context; the stderr fallback
    // stays a system message. JSON on stderr is still parsed as structured
    // output when stdout is empty, as it was before.
    // プレーンテキストのコンテキストとして昇格させるのは stdout だけで、stderr からのフォールバックは
    // システムメッセージのままにする。stdout が空のとき、stderr 上の JSON は従来どおり構造化出力として解析する。
    const parsedFromStdout = !isBlockingError && stdoutText !== '';

    if (textToParse) {
      // Structured output is a JSON object, possibly double-encoded as a
      // JSON string (applies to both exit 0 and exit 2). Anything else,
      // including bare JSON values such as `42` or `[1, 2]`, is plain text.
      // 構造化出力は JSON オブジェクトで、JSON 文字列として二重エンコードされている場合もある
      // （終了コード 0 と 2 の両方に適用）。それ以外は、`42` や `[1, 2]` のような単独の JSON 値も含めて
      // プレーンテキストとみなす。
      let parsed: unknown;
      let parseFailed = false;
      try {
        parsed = JSON.parse(textToParse);
        if (typeof parsed === 'string') {
          parsed = JSON.parse(parsed);
        }
      } catch {
        parseFailed = true;
      }
      if (
        !parseFailed &&
        parsed !== null &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed)
      ) {
        output = parsed as HookOutput;
        // 【補足】PreCompact が終了コード 2 で JSON を返したが理由が空の場合、stderr 全文を理由として補う
        // （圧縮がなぜ止められたのかをユーザーに示せるようにするため）。
        if (
          isBlockingError &&
          eventName === HookEventName.PreCompact &&
          ![output.stopReason, output.reason].some(
            (reason) => typeof reason === 'string' && reason.trim(),
          )
        ) {
          output.reason = textToParse;
        }
      } else if (
        parseFailed &&
        !isBlockingError &&
        textToParse.startsWith('{')
      ) {
        // Output that starts like a JSON object but does not parse is a
        // broken structured payload, not context or a message: as in
        // Claude Code, it is a non-blocking error and nothing of it reaches
        // the model. Exit code 2 still blocks on its stderr text below.
        // JSON オブジェクトのように始まるのに解析できない出力は、壊れた構造化ペイロードであって
        // コンテキストやメッセージではない。Claude Code と同様に非ブロッキングエラーとし、その内容は
        // 一切モデルに届けない。終了コード 2 の場合は（この分岐に入らず）下で stderr テキストによりブロックする。
        debugLogger.warn(
          `Hook "${hookConfig.name || hookConfig.command}" printed output that starts like a JSON object but is not valid JSON; it is ignored`,
        );
        return {
          hookConfig,
          eventName,
          success: false,
          outcome: 'non_blocking_error',
          error: new Error('Hook output is not valid JSON'),
          stdout,
          stderr,
          exitCode: exitCode ?? -1,
          duration,
        };
      } else {
        output = this.convertPlainTextToHookOutput(
          textToParse,
          isBlockingError
            ? exitCode
            : exitCode === EXIT_CODE_SUCCESS
              ? EXIT_CODE_SUCCESS
              : EXIT_CODE_NON_BLOCKING_ERROR,
          parsedFromStdout ? eventName : undefined,
        );
      }
    }

    // Stop and PreCompact consumers receive the output decision without the
    // process result.
    // Stop と PreCompact の受け手は、プロセスの結果（終了コード）を見ずに出力の decision だけを受け取る。
    // 【補足】そのため終了コード 2 の意味（ブロック）を decision: 'deny' として出力に埋め込んでおく。
    if (
      isBlockingError &&
      (eventName === HookEventName.Stop ||
        eventName === HookEventName.SubagentStop ||
        eventName === HookEventName.PreCompact) &&
      output?.decision !== 'block' &&
      output?.decision !== 'deny'
    ) {
      output = { ...output, decision: 'deny' };
    }

    const killedBySignal = exitCode === null;
    return {
      hookConfig,
      eventName,
      success: exitCode === EXIT_CODE_SUCCESS,
      // A signal this runner did not send (it returned above for its own
      // abort and timeout) leaves exitCode null: a failure, not a cancel.
      // このランナーが送っていないシグナル（自前の中断とタイムアウトは上で return 済み）で終了すると
      // exitCode は null になる。これはキャンセルではなく失敗として扱う。
      outcome:
        exitCode === EXIT_CODE_SUCCESS
          ? 'success'
          : exitCode === 2
            ? 'blocking'
            : 'non_blocking_error',
      output,
      stdout,
      stderr,
      exitCode: exitCode ?? -1,
      duration,
      ...(killedBySignal && {
        error: new Error('Hook killed by signal'),
      }),
    };
  }

  /**
   * Resolve project directory variables in a command string before launch.
   *
   * `QWEN_PROJECT_DIR`, `CLAUDE_PROJECT_DIR` and `GEMINI_PROJECT_DIR` are
   * always exported in the hook's environment. Bash expands exported
   * variables itself, so a bash command is passed through unchanged: a text
   * substitution would put shell quotes inside a double-quoted
   * `"$CLAUDE_PROJECT_DIR/..."` and break the path. cmd.exe never expands
   * `$VAR`, and PowerShell reads a bare `$VAR` as an undefined variable, so
   * for those shells each variable is replaced with the quoted project
   * directory. `$env:QWEN_PROJECT_DIR` in PowerShell does not match and is
   * left for the shell to read.
   *
   * 日本語
   * 起動前に、コマンド文字列中のプロジェクトディレクトリ変数を解決する。
   *
   * `QWEN_PROJECT_DIR`、`CLAUDE_PROJECT_DIR`、`GEMINI_PROJECT_DIR` は常にフックの環境変数として
   * export されている。bash は export された変数を自分で展開するので、bash 用コマンドはそのまま渡す。
   * テキスト置換をすると、ダブルクォートで囲まれた `"$CLAUDE_PROJECT_DIR/..."` の内側にシェルのクォートが
   * 入り込んでパスが壊れるため。cmd.exe は `$VAR` を一切展開せず、PowerShell は裸の `$VAR` を未定義変数と
   * して読むので、それらのシェルでは各変数をクォート済みのプロジェクトディレクトリに置換する。
   * PowerShell の `$env:QWEN_PROJECT_DIR` はマッチしないので、シェルが読むように残される。
   *
   * 【補足】replace の第 2 引数に文字列ではなく関数 `() => escapedCwd` を渡しているのは、置換文字列中の
   * `$&` や `$1` などの特殊パターンが解釈されるのを防ぐため（パスに `$` が含まれても安全）。
   */
  private expandCommand(
    command: string,
    input: HookInput,
    shellType: ShellType,
  ): string {
    if (shellType === 'bash') {
      return command;
    }
    debugLogger.debug(`Expanding hook command: ${command} (cwd: ${input.cwd})`);
    const escapedCwd = escapeShellArg(input.cwd, shellType);
    return command
      .replace(/\$GEMINI_PROJECT_DIR\b/g, () => escapedCwd)
      .replace(/\$CLAUDE_PROJECT_DIR\b/g, () => escapedCwd)
      .replace(/\$QWEN_PROJECT_DIR\b/g, () => escapedCwd);
  }

  /**
   * Convert plain text output to structured HookOutput.
   *
   * @param stdoutEvent The firing event, passed only when `text` is the
   *   hook's stdout. On a successful exit, stdout of a
   *   {@link PLAIN_TEXT_CONTEXT_EVENTS} event becomes additional context.
   *   （発火したイベント。`text` がフックの stdout である場合にだけ渡される。正常終了時、
   *   {@link PLAIN_TEXT_CONTEXT_EVENTS} に含まれるイベントの stdout は追加コンテキストになる）
   *
   * 日本語
   * プレーンテキストの出力を構造化された HookOutput に変換する。
   * 【補足】終了コードごとの変換: 0 → allow（追加コンテキスト or systemMessage）、
   * 1 → allow + 警告の systemMessage、それ以外（2 を含む）→ deny（テキストを理由とする）。
   */
  private convertPlainTextToHookOutput(
    text: string,
    exitCode: number,
    stdoutEvent?: HookEventName,
  ): HookOutput {
    if (exitCode === EXIT_CODE_SUCCESS) {
      if (stdoutEvent && PLAIN_TEXT_CONTEXT_EVENTS.has(stdoutEvent)) {
        return {
          decision: 'allow',
          reason: 'Hook executed successfully',
          hookSpecificOutput: {
            hookEventName: stdoutEvent,
            // Terminal escapes from colored tool output must not reach the
            // model; strip per line so newlines survive.
            // 色付きツール出力に含まれるターミナルのエスケープシーケンスはモデルに届けてはならない。
            // 改行が残るよう行ごとに除去する（改行自体も制御文字なので、全体に適用すると消えてしまう）。
            additionalContext: text
              .split('\n')
              .map((line) => stripAnsiAndControl(line))
              .join('\n'),
          },
        };
      }
      return {
        decision: 'allow',
        reason: 'Hook executed successfully',
        systemMessage: text,
      };
    } else if (exitCode === EXIT_CODE_NON_BLOCKING_ERROR) {
      // Non-blocking error (EXIT_CODE_NON_BLOCKING_ERROR = 1)
      // 非ブロッキングエラー（EXIT_CODE_NON_BLOCKING_ERROR = 1）
      return {
        decision: 'allow',
        reason: `Non-blocking error: ${text}`,
        systemMessage: `Warning: ${text}`,
      };
    } else {
      // All other non-zero exit codes (including 2) are blocking
      // その他の 0 以外の終了コード（2 を含む）はすべてブロッキング
      // 【補足】ただし commandResult() からは 0 / 1 / 2 しか渡されない（3 以上は 1 に丸められる）。
      return {
        decision: 'deny',
        reason: text,
      };
    }
  }
}
