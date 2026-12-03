/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview maybe() — error isolation wrapper for attachment generators.
 *
 * All attachment generators are wrapped with maybe() to ensure that a failure
 * in one generator does not crash the entire attachment pipeline. Errors are
 * silently logged (Silent Degradation pattern).
 *
 * 日本語
 * maybe() — 添付ジェネレーター用のエラー隔離ラッパー。
 *
 * すべての添付ジェネレーターは maybe() で包まれ、1 つのジェネレーターの失敗が添付パイプライン
 * 全体をクラッシュさせないようにする。エラーは黙ってログに記録される（静かな縮退
 * （Silent Degradation）パターン）。
 */

// 【補足】このファイルの役割:
// - maybe(): 例外を握りつぶして [] を返すラッパー。
// - withTimeout(): 例外に加え、指定時間内に終わらなければ [] を返すラッパー。
// - どちらも結果（成功・失敗・タイムアウト、件数、所要時間）を runLogger と
//   診断イベント（emitAttachmentGeneratorFinished）に記録する。
// - 主な呼び出し元: attachments/get-attachments.ts の getAttachments()。
// - 添付は「あれば便利な文脈情報」なので、取れなくてもターン自体は続行させるという設計。

import { runLogger } from '../utils/runLogger.js';
import { emitAttachmentGeneratorFinished } from '../utils/diagnosticInterceptors.js';

// 【補足】診断イベントに付ける相関 ID 群（どのセッション・ターン・ループ・フェーズの
// 計測かを紐付ける）。すべて任意。
export interface AttachmentGeneratorDiagnostics {
  sessionId?: string;
  turnId?: string;
  loopId?: string;
  phase?: string;
}

/**
 * Run an attachment generator, returning [] on any error.
 *
 * @param label - Short label for logs (e.g. 'file-generators.getChangedFiles') （ログ用の短いラベル）
 * @param f - Generator function that returns a Promise<A[]> （Promise<A[]> を返すジェネレーター関数）
 * @returns The generator result, or [] if the generator throws （ジェネレーターの結果。例外時は []）
 *
 * 日本語
 * 添付ジェネレーターを実行し、どんなエラーでも [] を返す。
 * 【補足】`<A>` はジェネリクスの型パラメーター（Java の <T> と同じ）。f を関数として
 * 受け取るのは、maybe() の try ブロック内で呼び出して同期的な例外も捕捉するため。
 * なお maybe() 自体にはタイムアウトが無い。getAttachments() 側で Promise.race により
 * 10 秒の上限をかけている。
 */
export async function maybe<A>(
  label: string,
  f: () => Promise<A[]>,
  diagnostics?: AttachmentGeneratorDiagnostics,
): Promise<A[]> {
  const start = Date.now();
  try {
    const result = await f();
    const durationMs = Date.now() - start;
    runLogger.log(
      `[attachment:${label}] ok count=${result.length} duration=${durationMs}ms`,
    );
    emitAttachmentGeneratorFinished({
      sessionId: diagnostics?.sessionId,
      turnId: diagnostics?.turnId,
      loopId: diagnostics?.loopId,
      phase: diagnostics?.phase,
      label,
      status: 'success',
      count: result.length,
      durationMs,
    });
    return result;
  } catch (err) {
    const durationMs = Date.now() - start;
    runLogger.log(
      `[attachment:${label}] error duration=${durationMs}ms`,
      err,
    );
    emitAttachmentGeneratorFinished({
      sessionId: diagnostics?.sessionId,
      turnId: diagnostics?.turnId,
      loopId: diagnostics?.loopId,
      phase: diagnostics?.phase,
      label,
      status: 'error',
      durationMs,
      error: err,
    });
    return [];
  }
}

/**
 * Wrap a generator in a Promise with an absolute timeout.
 * Returns [] if the generator doesn't complete within timeoutMs.
 *
 * 日本語
 * ジェネレーターを絶対タイムアウト付きの Promise で包む。
 * timeoutMs 以内に完了しなければ [] を返す。
 * 【補足】実装の要点:
 *   1. setTimeout で期限が来たら timeout を記録して [] で解決する。
 *   2. f() が先に終われば タイマーを解除して結果（成功）または []（失敗）で解決する。
 *   3. `settled` フラグで「最初に確定した方だけを採用」し、二重記録を防ぐ。
 * タイムアウトしても f() の処理自体は中断されない（結果が捨てられるだけ）。
 * 注意: f() が同期的に例外を投げた場合は .catch に届かず、この Promise は reject する。
 */
export async function withTimeout<A>(
  label: string,
  f: () => Promise<A[]>,
  timeoutMs: number,
  diagnostics?: AttachmentGeneratorDiagnostics,
): Promise<A[]> {
  const start = Date.now();
  return new Promise<A[]>((resolve) => {
    let settled = false;
    const finish = (result: A[]) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const timer = setTimeout(() => {
      runLogger.log(`[attachment:${label}] timeout after ${timeoutMs}ms`);
      emitAttachmentGeneratorFinished({
        sessionId: diagnostics?.sessionId,
        turnId: diagnostics?.turnId,
        loopId: diagnostics?.loopId,
        phase: diagnostics?.phase,
        label,
        status: 'timeout',
        durationMs: Date.now() - start,
      });
      finish([]);
    }, timeoutMs);

    f()
      .then((result) => {
        clearTimeout(timer);
        if (settled) return;
        emitAttachmentGeneratorFinished({
          sessionId: diagnostics?.sessionId,
          turnId: diagnostics?.turnId,
          loopId: diagnostics?.loopId,
          phase: diagnostics?.phase,
          label,
          status: 'success',
          count: result.length,
          durationMs: Date.now() - start,
        });
        finish(result);
      })
      .catch((err) => {
        clearTimeout(timer);
        if (settled) return;
        runLogger.log(`[attachment:${label}] error:`, err);
        emitAttachmentGeneratorFinished({
          sessionId: diagnostics?.sessionId,
          turnId: diagnostics?.turnId,
          loopId: diagnostics?.loopId,
          phase: diagnostics?.phase,
          label,
          status: 'error',
          durationMs: Date.now() - start,
          error: err,
        });
        finish([]);
      });
  });
}
