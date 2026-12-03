/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { isMainThread, threadId } from 'node:worker_threads';
import { unload as unloadExitHooks } from 'signal-exit';

// 【補足】このファイルの役割: プロセス（またはワーカースレッド）を確実に終了させる最終手段。
// cleanup.ts から呼ばれる。process.exit() は通常は戻ってこないが、終了リスナー内の例外などで失敗して
// 例外が飛んでくる場合がある。そのとき:
//  - メインスレッド: 失敗を診断ログに記録し、自分自身に SIGKILL を送って強制終了する。
//  - Worker スレッド（node:worker_threads 上で CLI が動く場合）: 同じ PID を共有するホストまで殺さないよう、
//    SIGKILL は使わず process.exit() を再試行し、それでも失敗したら signal-exit のフックを外して再度終了する。
// 失敗内容は sessionLogger を使わず、ファイルへ同期追記する（終了処理中でロガーが既に閉じている可能性があるため）。

// 【補足】ログに書く前に機密情報（トークン等）を伏せ字にする関数の型。
type RedactText = (text: string) => string;

// 【補足】例外オブジェクトから name/code/stack を安全に取り出し、ログ用の項目に変換する。
// stack は "    at ..." の行（呼び出し位置）だけを抜き出し、最大 2000 文字に制限する。
// `as const` を付けた配列は各要素がタプル（固定長・固定型）として扱われ、分割代入で型が保たれる。
function errorDetails(
  error: unknown,
  redact: RedactText,
): Record<string, unknown> {
  const details: Record<string, unknown> = {};
  const unreadable: string[] = [];
  if (
    error === null ||
    (typeof error !== 'object' && typeof error !== 'function')
  ) {
    return { errorName: typeof error };
  }
  for (const [field, target, limit] of [
    ['name', 'errorName', 200],
    ['code', 'errorCode', 200],
    ['stack', 'errorStack', 2000],
  ] as const) {
    try {
      // Read once: getters, proxies and lazy stack formatting may throw. A bad
      // optional field must not discard the base record or other useful fields.
      // 読むのは一度だけ。ゲッター、プロキシ、遅延評価されるスタックの整形は例外を投げ得る。
      // 任意フィールドの異常で基本レコードや他の有用なフィールドを捨てない。
      const value = (error as Record<string, unknown>)[field];
      if (typeof value === 'string') {
        // Reserve the stack budget for callsites: a long exception message must
        // not push the throwing callback out of the diagnostic. Custom stacks
        // without Node-style frames still get a bounded, redacted preview.
        // 呼び出し箇所のためにスタックの出力枠を確保し、長い例外メッセージによって例外を
        // 投げたコールバックが診断から押し出されるのを防ぐ。Node 形式のフレームが
        // ない独自スタックにも、機密部分を伏せて長さを制限した抜粋を用意する。
        const text =
          field === 'stack'
            ? (value.match(/^[ \t]+at .+$/gm)?.join('\n') ?? value)
            : value;
        // Redact before truncation so a cut-off credential is never logged.
        // 切り詰めた認証情報がそのままログに残らないよう、先に機密部分を伏せる。
        details[target] = redact(text).slice(0, limit);
      } else if (typeof value === 'number' && Number.isFinite(value)) {
        details[target] = value;
      }
    } catch {
      unreadable.push(field);
    }
  }
  if (unreadable.length) details['unreadableErrorFields'] = unreadable;
  return details;
}

// 【補足】終了失敗を JSON 1 行としてログファイルに同期追記する（attempt は何回目の試行か、action は次に取る手段）。
function recordExitFailure(
  code: number,
  error: unknown,
  attempt: number,
  action: string,
  getLogPath: () => string,
  redact: RedactText,
): void {
  try {
    // An earlier exit listener may already have closed sessionLogger. Append
    // synchronously with a fresh descriptor, without touching protocol streams.
    // 先に呼ばれた終了リスナーが sessionLogger を閉じている場合がある。
    // プロトコルのストリームには触れず、新しいファイル記述子から同期的に追記する。
    const logPath = getLogPath();
    mkdirSync(dirname(logPath), { recursive: true });
    appendFileSync(
      logPath,
      JSON.stringify({
        ts: new Date().toISOString(),
        level: 'error',
        event: 'process_exit_failed',
        pid: process.pid,
        threadId,
        isMainThread,
        exitCode: code,
        attempt,
        action,
        ...errorDetails(error, redact),
      }) + '\n',
      'utf8',
    );
  } catch {
    // Diagnostic failure must not prevent termination or escalate its scope.
    // 診断の失敗で終了を妨げたり、終了させる対象を増やしたりしない。
  }
}

/**
 * Exit the current runtime without allowing a Worker to kill its host.
 * Main-thread Bun exits retain the SIGKILL fallback for a closed TTY (EIO).
 */
// Worker がホストを停止させることなく、現在のランタイムを終了する。
// メインスレッドの Bun の終了では、TTY が閉じた場合（EIO）の代替手段として SIGKILL を維持する。
// 【補足】戻り値型 never は「この関数は正常には戻らない」ことを表す（Java には無い型）。
// 最後の `return undefined as never` は、型の上で辻褄を合わせるためのもので、通常は到達しない。
// Bun（Node 互換の別ランタイム）では端末が閉じると process.exit() が EIO で失敗することがあり、その対策。
export function exitOrKill(
  code: number,
  getLogPath: () => string,
  redact: RedactText,
): never {
  try {
    process.exit(code);
  } catch (error) {
    // Tests replace process.exit with a throwing spy; preserve that signal.
    // テストでは process.exit を例外を投げるスパイに置き換える。その例外を維持する。
    if (isMainThread && process.env['NODE_ENV'] === 'test') throw error;

    recordExitFailure(
      code,
      error,
      1,
      isMainThread ? 'kill_process' : 'retry_worker_exit',
      getLogPath,
      redact,
    );

    if (isMainThread) {
      process.kill(process.pid, 'SIGKILL');
    } else {
      try {
        // Node sets _exiting before emitting 'exit', so a retry skips ordinary
        // listeners. signal-exit also wraps reallyExit: its callbacks may still
        // run here if an ordinary listener prevented their first invocation.
        // Node は 'exit' の発行前に _exiting を設定するため、再試行時は通常の
        // リスナーを飛ばす。signal-exit は reallyExit もラップしており、
        // 通常のリスナーによって最初の実行が阻まれた場合は、そのコールバックがここで動くことがある。
        process.exit(code);
      } catch (retryError) {
        recordExitFailure(
          code,
          retryError,
          2,
          'unload_exit_hooks_and_retry_worker_exit',
          getLogPath,
          redact,
        );
        // Restore the runtime's reallyExit after the second callback failure.
        // This is signal-exit's public teardown API; never signal the shared PID
        // or reach into Node's private bindings to terminate a Worker.
        // コールバックが２回目も失敗した後、ランタイムの reallyExit を復元する。
        // signal-exit が公開する後片付け API を使う。Worker を終了するために
        // 共有 PID にシグナルを送ったり、Node の非公開バインディングを操作したりしない。
        unloadExitHooks();
        process.exit(code);
      }
    }
  }
  return undefined as never;
}
