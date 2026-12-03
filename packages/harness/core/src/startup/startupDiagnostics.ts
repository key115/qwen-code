/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI 起動時の各処理（フェーズ / 操作）の所要時間と成否をプロセスログに
// 記録する診断ユーティリティ。処理そのものの結果は一切変えず、「観測するだけ」なのが設計の要点。
// 例: diagnostics.phase('load_settings', () => loadSettings()) のように処理を包むと、
// 開始・5 秒経っても終わらない（still_pending）・終了 をログに出す。
// 主な利用箇所: config/config.ts、packages/harness/cli/src/startup/startupWorkspace.ts、
// packages/harness/cli/src/startup/rootCommandHandler.ts。

import { performance } from 'node:perf_hooks';
import { isMainThread, threadId } from 'node:worker_threads';
import { runLogger } from '../utils/runLogger.js';

// 【補足】この時間（5 秒）を超えたら「遅い」とみなしてログに出すしきい値。
export const STARTUP_SLOW_THRESHOLD_MS = 5_000;

type Outcome = 'resolved' | 'rejected';

/** Result attributes: static values and counts only, never paths or prompt text. （結果の属性: 固定値と件数だけを入れ、パスやプロンプト本文は決して入れない） */
// 【補足】ログはサポート用に共有されることがあるため、個人情報や機密になり得る値を含めない方針。
export type StartupPhaseAttrs = Readonly<
  Record<string, string | number | boolean>
>;

/** Optional sink so callers can forward existing startup diagnostics. （呼び出し側が既存の起動診断を転送できるようにする任意の受け口（sink）） */
export interface StartupPhaseObservation {
  readonly kind: 'phase' | 'operation';
  readonly name: string;
  readonly durationMs: number;
  readonly status: Outcome;
  readonly attrs?: StartupPhaseAttrs;
}

export type StartupPhaseObserver = (record: StartupPhaseObservation) => void;
// 【補足】プロセス全体で一意な観測 ID の連番。同じ観測の started/still_pending/finished をログ上で対応付ける。
let nextObservationId = 0;

/** Lexical classification only: drive letters may themselves be network mounts. （文字列の見た目だけによる分類。ドライブ文字自体がネットワークマウントの場合もある） */
// 【補足】ワークスペースのパスを posix / windows_drive / unc（\\server\share 形式のネットワークパス）/ other
// に分類する。パスそのものはログに出さず、種類だけを出すことで「ネットワークドライブ上だと起動が遅い」
// といった傾向を分析できるようにしている。
export function startupPathKind(value: string): string {
  const normalized = value.replaceAll('\\', '/');
  if (/^\/\/[?.]\/UNC\//i.test(normalized)) return 'unc';
  if (/^\/\/[?.]\/[a-z]:\//i.test(normalized)) return 'windows_drive';
  if (/^\/\/[^/]+\/[^/]+/.test(normalized)) return 'unc';
  if (/^[a-z]:\//i.test(normalized)) return 'windows_drive';
  return normalized.startsWith('/') ? 'posix' : 'other';
}

/**
 * Process-log observations, never readiness gates. Actions run immediately and
 * callers receive the original promise (including its original rejection).
 *
 * 日本語
 * プロセスログへの観測記録であり、準備完了を待つための関門（readiness gate）ではない。処理はすぐに
 * 実行され、呼び出し側は元の Promise（元の reject も含む）をそのまま受け取る。
 */
export class StartupDiagnostics {
  private readonly pathKind: string;

  constructor(
    private readonly sessionId: string,
    cwd: string,
    private readonly onObservation?: StartupPhaseObserver,
  ) {
    this.pathKind = startupPathKind(cwd);
  }

  /** `describe` turns the resolved value into attributes on the finished record. （`describe` は解決値を、終了記録に付ける属性へ変換する） */
  // 【補足】phase は重要な段階で、開始・終了を常にログに出す。下の operation は細かい操作で、
  // 失敗したか 5 秒以上かかったときだけ終了をログに出す（ログ量を抑えるため）。
  phase<T>(
    name: string,
    action: () => Promise<T>,
    describe?: (result: T) => StartupPhaseAttrs,
  ): Promise<T> {
    return this.observe('phase', name, action, describe);
  }

  operation<T>(name: string, action: () => Promise<T>): Promise<T> {
    return this.observe('operation', name, action);
  }

  private observe<T>(
    kind: 'phase' | 'operation',
    name: string,
    action: () => Promise<T>,
    describe?: (result: T) => StartupPhaseAttrs,
  ): Promise<T> {
    const startedAt = performance.now();
    const observationId = ++nextObservationId;
    const log = (
      event: string,
      status?: Outcome,
      attrs?: StartupPhaseAttrs,
    ): void => {
      try {
        runLogger.log('[startup.diagnostic]', {
          ...attrs,
          event,
          kind,
          name,
          observation_id: observationId,
          session_id: this.sessionId,
          pid: process.pid,
          thread_id: threadId,
          is_main_thread: isMainThread,
          workspace_path_kind: this.pathKind,
          duration_ms: Math.round(performance.now() - startedAt),
          ...(status ? { status } : {}),
        });
      } catch {
        // Diagnostics must not change task outcomes, even if the writer fails.
        // 書き込み側が失敗しても、診断が処理の結果を変えてはならない。
      }
    };
    if (kind === 'phase') log('started');
    // One observation, not a deadline or periodic heartbeat. An unref'ed timer
    // must not keep a hung/background startup task's process alive.
    // 観測は 1 回だけで、期限（deadline）や定期的なハートビートではない。unref したタイマーは、
    // 固まった/バックグラウンドの起動タスクのためにプロセスを生かし続けてはならない。
    // 【補足】Node.js は有効なタイマーが残っているとプロセスを終了しない。unref() するとそのタイマーは
    // 「プロセス終了を妨げない」扱いになる。
    const timer = setTimeout(
      () => log('still_pending'),
      STARTUP_SLOW_THRESHOLD_MS,
    );
    timer.unref();
    const finish = (status: Outcome, attrs?: StartupPhaseAttrs): void => {
      clearTimeout(timer);
      const durationMs = Math.round(performance.now() - startedAt);
      if (
        kind === 'phase' ||
        status === 'rejected' ||
        durationMs >= STARTUP_SLOW_THRESHOLD_MS
      ) {
        log('finished', status, attrs);
      }
      try {
        this.onObservation?.({ kind, name, durationMs, status, attrs });
      } catch {
        // An observer failure is diagnostics-only and must not change the outcome.
        // オブザーバーの失敗は診断だけの問題であり、結果を変えてはならない。
      }
    };
    const describeResult = (result: T): StartupPhaseAttrs | undefined => {
      if (!describe) return undefined;
      try {
        return describe(result);
      } catch {
        return undefined;
      }
    };
    // 【補足】action() の Promise に完了時の記録処理を「横から」ぶら下げつつ、呼び出し側には元の Promise を
    // そのまま返す。`void` は「この then の戻り値（新しい Promise）は使わない」と明示する書き方。
    // then の第 2 引数で reject を処理しているので、未処理の reject 警告もここでは発生しない。
    // action() が同期的に例外を投げた場合は catch で記録してから再 throw する。
    try {
      const promise = action();
      void promise.then(
        (result) => finish('resolved', describeResult(result)),
        () => finish('rejected'),
      );
      return promise;
    } catch (error) {
      finish('rejected');
      throw error;
    }
  }
}
