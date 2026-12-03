/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import treeKill from 'tree-kill';
import {
  getShellConfiguration,
  type ShellConfiguration,
} from '../utils/shell-utils.js';
import { getPlatform } from '../utils/platform.js';
import { runLogger } from '../utils/runLogger.js';
import {
  resolveShellPrefix,
  wrapPosixShellCommand,
} from '../utils/shell/shellPrefix.js';
import {
  normalizeWindowsBashCommand,
  prependWindowsExecutableDirectoryToPath,
  tryFindGitBashPathForOptionalRunner,
} from '../utils/windowsPaths.js';
import type { StatusLineConfig, StatusLineCommandInput } from './types.js';

// 【補足】このファイルの役割:
// settings.json の `statusLine.command` に設定されたユーザー定義コマンドを子プロセスとして起動し、
// セッション情報の JSON を stdin で渡して、stdout に出力された文字列（入力プロンプト下に表示する行）を受け取る。
// 主な呼び出し元: packages/harness/cli/src/ui/components/StatusLine.tsx（画面更新のたびに実行し、
// 前回の実行は AbortSignal で中断する）。
// 実装上の主な論点:
//   1. タイムアウト（既定 5 秒）と呼び出し元からの中断を AbortSignal.any で 1 本にまとめる
//   2. 中断時にはプロセスツリー（孫プロセスまで）を確実に終了させる（POSIX はプロセスグループ、Windows は tree-kill）
//   3. Windows では Git Bash があれば bash で、無ければ PowerShell 等の既定シェルで実行する
// ステータスラインは「無くても困らない」任意機能なので、失敗はすべて undefined を返して静かに諦める設計。

/** Default timeout for statusline command execution (5 seconds). （ステータスラインコマンド実行の既定タイムアウト: 5 秒） */
const STATUS_LINE_TIMEOUT_MS = 5000;

/** Grace period before an unresponsive status line process tree is killed. （応答しないプロセスツリーを強制終了（SIGKILL）するまでの猶予時間） */
const STATUS_LINE_TERMINATION_GRACE_MS = 1500;

/** Native-compatible cadence for observing detached POSIX process groups. （切り離した POSIX プロセスグループの終了を監視するポーリング間隔。ネイティブ実装と同じ周期） */
const STATUS_LINE_EXIT_POLL_MS = 100;

// 【補足】プロセスツリー（プロセスグループとルートプロセス）がすべて終了したかを判定する。
// `process.kill(pid, 0)` はシグナル 0 を送る＝実際には何も送らず「存在確認」だけを行う UNIX の慣用句。
// -pid はプロセスグループ全体、pid はルートプロセス単体を指す。
// 両方とも ESRCH（該当プロセスなし）で失敗したときだけ「終了済み」とみなす。
// EPERM など他のエラーは「まだ存在するかもしれない」と安全側に倒して false を返す。
function hasProcessTreeExited(pid: number): boolean {
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, 0);
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return false;
    }
  }

  return true;
}

/**
 * Signal the child's detached process group WITHOUT forking a helper process.
 *
 * Safety: `process.kill(-0, …)` targets the caller's OWN process group and
 * `process.kill(-1, …)` every process the user owns, so refuse anything that is
 * not a real child pid (mirrors killHookProcessGroup in hooks/hookRunner.ts and
 * killProcessGroup in utils/process-utils.ts).
 *
 * 日本語
 * ヘルパープロセスを fork せずに、子プロセスの（切り離された）プロセスグループへシグナルを送る。
 *
 * 安全対策: `process.kill(-0, …)` は呼び出し元自身のプロセスグループを、
 * `process.kill(-1, …)` はユーザーが所有する全プロセスを対象にしてしまう。
 * そのため実在する子プロセスの pid（2 以上の整数）以外は拒否する
 * （hooks/hookRunner.ts の killHookProcessGroup、utils/process-utils.ts の killProcessGroup と同じ方針）。
 * 【補足】負の pid を渡すと「その pid がリーダーのプロセスグループ全体」へシグナルが届く（POSIX の仕様）。
 * ESRCH（既に終了済み）は想定内なので無視し、それ以外のエラーだけデバッグログに残す。
 */
function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  if (!Number.isInteger(pid) || pid <= 1) return;
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
      runLogger.debug(
        `StatusLine process group ${signal} failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}

/** Windows-only descendant teardown; `tree-kill` shells out to `taskkill`. （Windows 専用の子孫プロセス終了処理。`tree-kill` は内部で `taskkill` コマンドを呼び出す） */
// 【補足】tree-kill はコールバック形式の API なので、Promise で包んで await できるようにしている。
// 失敗してもログに残すだけで必ず resolve する（reject しない）＝呼び出し側で例外処理が不要になる。
function killDescendantProcesses(
  pid: number,
  signal: NodeJS.Signals,
): Promise<void> {
  return new Promise((resolve) => {
    try {
      treeKill(pid, signal, (error) => {
        if (error) {
          runLogger.debug(
            `StatusLine process tree ${signal} failed: ${error.message}`,
          );
        }
        resolve();
      });
    } catch (error) {
      runLogger.debug(
        `StatusLine process tree ${signal} failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      resolve();
    }
  });
}

/**
 * Tear down a status line process tree.
 *
 * POSIX: the child is spawned with `detached: true`, so `child.pid` leads its
 * own process group and a single non-forking `process.kill(-pid, signal)`
 * reaches every descendant (including reparented grandchildren). `tree-kill`
 * MUST NOT be used here: on macOS it spawns `pgrep -P <pid>` per tree node, and
 * every status line refresh aborts the previous run — so a saturated process
 * table makes those `pgrep` forks fail with EAGAIN exactly when cleanup matters
 * most, leaving the helpers standing and amplifying the fork storm that
 * exhausted `kern.maxprocperuid` in the first place. Same rationale as the
 * command-hook teardown (docs/designs/2026-07-23-hook-process-group-teardown.md).
 *
 * Windows: unchanged — no process groups, so descendants are torn down with
 * `tree-kill`/`taskkill`.
 *
 * 日本語
 * ステータスラインのプロセスツリーを終了させる。
 *
 * POSIX: 子プロセスは `detached: true` で起動しているので、`child.pid` が自身のプロセスグループの
 * リーダーになる。したがって fork を伴わない `process.kill(-pid, signal)` を 1 回呼ぶだけで、
 * （親が変わった孫プロセスも含め）すべての子孫に届く。ここで `tree-kill` を使ってはならない:
 * macOS の tree-kill はツリーの各ノードごとに `pgrep -P <pid>` を起動するうえ、
 * ステータスラインは更新のたびに前回の実行を中断する。そのためプロセステーブルが飽和すると、
 * まさに後始末が最も必要なタイミングで `pgrep` の fork が EAGAIN で失敗し、ヘルパーが残り続け、
 * そもそも `kern.maxprocperuid`（ユーザーあたり最大プロセス数）を使い切った fork の嵐をさらに悪化させる。
 * コマンドフックの終了処理と同じ理由（docs/designs/2026-07-23-hook-process-group-teardown.md）。
 *
 * Windows: 従来どおり。プロセスグループが無いので、子孫は `tree-kill`/`taskkill` で終了させる。
 */
function killStatusLineProcessTree(
  pid: number | undefined,
  signal: NodeJS.Signals,
  isWindows: boolean,
): Promise<void> {
  if (!pid || pid <= 1) return Promise.resolve();

  if (!isWindows) {
    signalProcessGroup(pid, signal);
    return Promise.resolve();
  }

  return killDescendantProcesses(pid, signal);
}

/**
 * Gracefully stop a status line tree, then force-kill it after the same grace
 * period used by the native runner. POSIX checks the detached group every
 * 100ms and cancels the force timer only after both PGID and root PID vanish.
 *
 * 日本語
 * ステータスラインのプロセスツリーをまず穏やかに停止（SIGTERM）し、ネイティブ実装と同じ猶予時間が
 * 過ぎたら強制終了（SIGKILL）する。POSIX では切り離したプロセスグループを 100ms ごとに確認し、
 * PGID（プロセスグループ）とルート PID の両方が消えたときだけ強制終了タイマーを取り消す。
 * 【補足】処理の流れ:
 *   1. SIGTERM を送る
 *   2. 1.5 秒後に SIGKILL を送るタイマーをセット
 *   3. （POSIX のみ）SIGTERM 送信後、100ms 間隔で終了を確認し、全て終わっていればタイマーを解除
 * `unref()` は「このタイマーだけが残っていても Node.js プロセスの終了を妨げない」ようにする指定。
 * 戻り値は void で、呼び出し元は終了完了を待たない（fire-and-forget）。
 */
function terminateStatusLineProcessTree(
  pid: number | undefined,
  isWindows: boolean,
): void {
  if (!pid || pid <= 1) return;

  const termination = killStatusLineProcessTree(pid, 'SIGTERM', isWindows);
  let exitPollHandle: ReturnType<typeof setInterval> | undefined;
  let forceKillHandle: ReturnType<typeof setTimeout> | undefined = setTimeout(
    () => {
      forceKillHandle = undefined;
      if (exitPollHandle) clearInterval(exitPollHandle);
      void killStatusLineProcessTree(pid, 'SIGKILL', isWindows);
    },
    STATUS_LINE_TERMINATION_GRACE_MS,
  );
  forceKillHandle.unref();

  if (isWindows) return;

  const clearForceKillIfExited = () => {
    if (!forceKillHandle || !hasProcessTreeExited(pid)) return;
    clearTimeout(forceKillHandle);
    forceKillHandle = undefined;
    if (exitPollHandle) {
      clearInterval(exitPollHandle);
      exitPollHandle = undefined;
    }
  };

  void termination.then(() => {
    clearForceKillIfExited();
    if (!forceKillHandle) return;
    exitPollHandle = setInterval(
      clearForceKillIfExited,
      STATUS_LINE_EXIT_POLL_MS,
    );
    exitPollHandle.unref();
  });
}

/**
 * Prefer an already available Git Bash for Windows status line commands.
 * Status lines are optional, so a missing or invalid installation falls back
 * to PowerShell without waiting for managed environment preparation.
 *
 * 日本語
 * Windows のステータスラインコマンドには、既に利用可能な Git Bash を優先して使う。
 * ステータスラインは任意機能なので、Git Bash が無い・壊れている場合は、管理環境の準備を
 * 待つことなく PowerShell にフォールバックする。
 * 【補足】このコメントは直下の定数ではなく getStatusLineShellConfiguration() の方針を説明している。
 * SHELL_PROBE_ABORTED は「Git Bash の探索中に中断された」ことを表す番兵値（sentinel）。
 * Symbol を使うことで、探索結果の string / null と絶対に衝突しない一意な値になる。
 */
const SHELL_PROBE_ABORTED = Symbol('shell-probe-aborted');

/** Wait for a shared probe without allowing it to delay caller cancellation. （共有された探索処理の完了を待つが、呼び出し元の中断を遅らせないようにする） */
// 【補足】探索 Promise（probe）は複数の呼び出しで共有されうるため、中断されても probe 自体は止めず、
// 「待つのをやめる」だけにする。probe の完了と中断のどちらか早い方で一度だけ resolve する（settled フラグ）。
// 探索が失敗した場合は null（＝Git Bash 無し）として扱い、既定シェルへフォールバックさせる。
function waitForGitBashProbeOrAbort(
  probe: Promise<string | null>,
  signal: AbortSignal,
): Promise<string | null | typeof SHELL_PROBE_ABORTED> {
  if (signal.aborted) return Promise.resolve(SHELL_PROBE_ABORTED);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (
      value: string | null | typeof SHELL_PROBE_ABORTED,
    ) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const onAbort = () => finish(SHELL_PROBE_ABORTED);

    signal.addEventListener('abort', onAbort, { once: true });
    void probe.then(
      (value) => finish(value),
      (error) => {
        runLogger.debug(
          `StatusLine shell discovery error: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        finish(null);
      },
    );
  });
}

// 【補足】コマンド実行に使うシェルを決める。Windows では Git Bash を優先し（bash -c "<command>"）、
// 見つからなければ getShellConfiguration()（OS 既定のシェル設定）を使う。
// 探索中に中断された場合は undefined を返し、呼び出し元はコマンドを実行せずに終了する。
async function getStatusLineShellConfiguration(
  signal: AbortSignal,
): Promise<ShellConfiguration | undefined> {
  if (getPlatform() === 'windows') {
    if (signal.aborted) return undefined;
    const gitBashPath = await waitForGitBashProbeOrAbort(
      tryFindGitBashPathForOptionalRunner(),
      signal,
    );
    if (gitBashPath === SHELL_PROBE_ABORTED) return undefined;
    if (gitBashPath) {
      return {
        executable: gitBashPath,
        argsPrefix: ['-c'],
        shell: 'bash',
      };
    }
  }

  return getShellConfiguration();
}

/** Match the Windows Git Bash launch environment used by shell-form runners. （他のシェル実行系と同じ Windows Git Bash の起動環境に揃える） */
// 【補足】Windows + bash の場合だけ環境変数をコピーして調整する: Git Bash の実行ファイルのディレクトリを
// PATH の先頭に追加し、SHELL 変数を Git Bash のパスにする。Windows の環境変数名は大文字小文字を
// 区別しないため、既存のキー（Shell / SHELL など）を探してから上書きしている。
// それ以外の環境では undefined を返し、spawn は親プロセスの環境変数をそのまま継承する。
function getStatusLineSpawnEnvironment(
  shellConfig: ShellConfiguration,
): NodeJS.ProcessEnv | undefined {
  if (
    getPlatform() !== 'windows' ||
    shellConfig.shell !== 'bash'
  ) {
    return undefined;
  }

  const env = { ...process.env };
  prependWindowsExecutableDirectoryToPath(env, shellConfig.executable);
  const shellKey =
    Object.keys(env).find((key) => key.toUpperCase() === 'SHELL') ?? 'SHELL';
  env[shellKey] = shellConfig.executable;
  return env;
}

/**
 * Result of a statusline command execution.
 *
 * 日本語
 * ステータスラインコマンドの実行結果。
 * 【補足】【注意: 実装との差異】この型はエクスポートされているが、executeStatusLineCommand() 自体は
 * 文字列（または undefined）を返し、この型はリポジトリ内のどこからも使われていない。
 */
export interface StatusLineCommandResult {
  /** Whether the command was aborted before completing. （完了前に中断されたかどうか） */
  aborted: boolean;
  /** Process exit status code (0 = success). （プロセスの終了コード。0 = 成功） */
  status: number;
  /** Captured stdout. （取得した標準出力） */
  stdout: string;
  /** Captured stderr. （取得した標準エラー出力） */
  stderr: string;
}

/**
 * Executes the user-configured statusline command.
 *
 * The command receives a JSON blob on stdin containing rich session data
 * (model, workspace, context window, etc.) and is expected to print
 * lines to stdout that will be rendered below the input prompt.
 * ANSI escape codes are preserved so scripts can emit colors.
 *
 * 日本語
 * ユーザーが設定したステータスラインコマンドを実行する。
 *
 * コマンドは stdin でセッションの詳細データ（モデル、ワークスペース、コンテキストウィンドウ等）を
 * 含む JSON を受け取り、入力プロンプトの下に表示される行を stdout に出力することが期待される。
 * スクリプトが色を出せるよう、ANSI エスケープコードはそのまま保持する。
 *
 * 【補足】処理の流れ:
 *   1. 設定が無効なら何もしない
 *   2. タイムアウト用 AbortController と呼び出し元の signal を AbortSignal.any で合成
 *   3. シェルを決定（Windows は Git Bash 探索。探索時間もタイムアウトに含まれる）
 *   4. コマンド文字列を調整（Windows bash 用の正規化、シェルプレフィックスでのラップ）
 *   5. spawn で起動し、stdin に JSON を書き込む
 *   6. close（正常終了）/ error / abort のいずれか最初の 1 つだけで Promise を確定（settled フラグ）
 * 終了コード 0 かつ空行を除いた出力がある場合だけ文字列を返し、それ以外はすべて undefined。
 *
 * @param statusLine  The statusLine config from settings.json
 * @param input       The JSON session data to pipe on stdin
 * @param signal      Optional AbortSignal to cancel the execution
 * @param timeoutMs   Timeout in milliseconds (default 5 000)
 * @param logResult   Whether to log the result for debugging
 * @returns The trimmed stdout output, or `undefined` on error / empty output
 * （各引数の訳: statusLine = settings.json の statusLine 設定 / input = stdin に流すセッション情報 JSON /
 *  signal = 実行を取り消すための任意の AbortSignal / timeoutMs = タイムアウト（ミリ秒、既定 5000）/
 *  logResult = デバッグ用に結果をログ出力するか。戻り値 = 前後の空白を除いた stdout、エラー時や出力が空なら undefined）
 */
export async function executeStatusLineCommand(
  statusLine: StatusLineConfig,
  input: StatusLineCommandInput,
  signal?: AbortSignal,
  timeoutMs: number = STATUS_LINE_TIMEOUT_MS,
  logResult = false,
): Promise<string | undefined> {
  if (!statusLine || statusLine.type !== 'command' || !statusLine.command) {
    return undefined;
  }

  // 【補足】AbortSignal.any([...]) は「渡したどれか 1 つが中断されたら中断される」合成シグナルを作る。
  // これでユーザー起因の中断とタイムアウトを同じ経路（onAbort）で扱える。
  const startedAt = Date.now();
  const timeoutController = new AbortController();
  const timeoutHandle = setTimeout(() => timeoutController.abort(), timeoutMs);
  timeoutHandle.unref();
  const timeoutSignal = timeoutController.signal;
  const abortSignal = signal
    ? AbortSignal.any([signal, timeoutSignal])
    : timeoutSignal;
  try {
    const shellConfig = await getStatusLineShellConfiguration(abortSignal);
    if (!shellConfig || abortSignal.aborted) return undefined;

    const isWindows = getPlatform() === 'windows';
    const originalCommand = statusLine.command;
    let command =
      isWindows && shellConfig.shell === 'bash'
        ? normalizeWindowsBashCommand(originalCommand)
        : originalCommand;
    if (shellConfig.shell !== 'powershell') {
      const shellPrefix = resolveShellPrefix();
      if (shellPrefix) {
        command = wrapPosixShellCommand(command, shellPrefix);
      }
    }
    const spawnEnv = getStatusLineSpawnEnvironment(shellConfig);

    // 【補足】ここからはコールバック形式の子プロセス API を Promise に包んでいる。
    // detached: true（POSIX のみ）にすると子が新しいプロセスグループのリーダーになり、
    // 中断時にグループごとまとめて kill できる（killStatusLineProcessTree 参照）。
    // shell: false なのは、自前で決めたシェル実行ファイルに `-c <command>` を渡しているため。

    return await new Promise<string | undefined>((resolve) => {
      if (abortSignal.aborted) {
        resolve(undefined);
        return;
      }

      let stdout = '';
      let stderr = '';
      let settled = false;

      const child = spawn(
        shellConfig.executable,
        [...shellConfig.argsPrefix, command],
        {
          cwd: input.workspace?.current_dir ?? input.cwd,
          stdio: ['pipe', 'pipe', 'pipe'],
          shell: false,
          detached: !isWindows,
          windowsHide: true,
          ...(spawnEnv ? { env: spawnEnv } : {}),
        },
      );

      // Pipe JSON input on stdin
      // stdin に JSON 入力を流し込む
      try {
        child.stdin.write(JSON.stringify(input));
        child.stdin.end();
      } catch {
        // stdin may be closed if the process already exited
        // プロセスが既に終了していると stdin が閉じている場合があるので、例外は無視する
      }

      child.stdout.on('data', (data: Buffer) => {
        stdout += data.toString();
      });

      child.stderr.on('data', (data: Buffer) => {
        stderr += data.toString();
      });

      // The combined signal's timeout started before shell discovery, so probe
      // time counts against the same end-to-end status line deadline.
      // 合成シグナルのタイムアウトはシェル探索の前から計測が始まっているので、探索にかかった時間も
      // ステータスライン全体の同じ締め切りに含まれる。
      const onAbort = () => {
        if (!settled) {
          settled = true;
          terminateStatusLineProcessTree(child.pid, isWindows);
          if (timeoutSignal.aborted) {
            runLogger.debug(
              `StatusLine command timed out after ${Date.now() - startedAt}ms`,
            );
          }
          resolve(undefined);
        }
      };
      abortSignal.addEventListener('abort', onAbort, { once: true });

      child.on('error', (error) => {
        if (!settled) {
          settled = true;
          abortSignal.removeEventListener('abort', onAbort);
          runLogger.debug(`StatusLine command error: ${error.message}`);
          resolve(undefined);
        }
      });

      child.on('close', (code) => {
        if (!settled) {
          settled = true;
          abortSignal.removeEventListener('abort', onAbort);

          if (code === 0) {
            // Join non-empty lines
            // 空でない行だけを改行で連結する
            const output = stdout
              .trim()
              .split('\n')
              .filter((line) => line.trim().length > 0)
              .join('\n');

            if (output) {
              if (logResult) {
                runLogger.log(
                  `StatusLine [${originalCommand}] completed with status ${code}`,
                );
              }
              resolve(output);
            } else {
              resolve(undefined);
            }
          } else {
            if (logResult) {
              runLogger.warn(
                `StatusLine [${originalCommand}] completed with status ${code}`,
              );
              if (stderr) {
                runLogger.warn(`StatusLine stderr: ${stderr.slice(0, 5000)}`);
              }
            }
            resolve(undefined);
          }
        }
      });
    });
  } finally {
    clearTimeout(timeoutHandle);
  }
}
