/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { GenerateContentResponseUsageMetadata } from '@google/genai';
import { getErrorStatus, getErrorType } from '../utils/errors.js';

// 【補足】このファイルの役割: 1 回のモデル（LLM）呼び出しの結果（成否・所要時間・トークン使用量・
// TTFT など）を「観測（observation）」として収集し、呼び出し元が登録したコールバックへ渡す仕組み。
// - スコープの登録: packages/core/src/managed-runtime/managed-session-diagnostics.ts の run() が
//   withModelObservationScope() でセッション単位の統計収集先を登録する。
// - ソース種別の切替: packages/core/src/services/chatCompressionService.ts が
//   withModelObservationSource('compression', ...) で「履歴圧縮のための呼び出し」と区別する。
// - 観測の開始/終了: packages/core/src/core/loggingContentGenerator/loggingContentGenerator.ts が
//   startModelInvocationObservation() を呼び、戻り値の update()/touchStream()/finish() を使う。
// スコープは AsyncLocalStorage で非同期処理をまたいで伝播するため、引数で受け渡す必要がない。
// OpenTelemetry とは独立した仕組みで、テレメトリが無効でも動作する。

// 【補足】文字列リテラルのユニオン型（Java の enum に近いが、実体はただの文字列）。
// 'main' は通常の会話ターン、'hook' はフック処理内の呼び出し、'compression' は履歴圧縮用の呼び出し。
export type ModelObservationSource = 'main' | 'hook' | 'compression';
// 【補足】呼び出しの結末。'interrupted' はストリームが一定時間（下の touchStream 参照）放置され、
// 正常終了もエラーも観測できなかったケースを表す。
export type ModelObservationOutcome =
  | 'success'
  | 'error'
  | 'cancelled'
  | 'interrupted';
// 【補足】エラー時の失敗分類。finish() 内で HTTP ステータスやエラー型名から判定される。
export type ModelObservationFailure =
  | 'http'
  | 'transport'
  | 'timeout'
  | 'other';

// 【補足】1 回のモデル呼び出しについて observe コールバックへ渡されるレコード。
// at は終了時刻（epoch ミリ秒）、durationMs は開始からの経過時間、ttftMs は最初のトークンまでの時間
// （Time To First Token）、backoffRetryOrdinal は何回目のリトライか（初回は 0）。
// statusCode は 100〜599 の HTTP ステータスのみ保持し、それ以外は null。
export interface ModelInvocationObservation {
  readonly executionId: string;
  readonly source: ModelObservationSource;
  readonly model: string;
  readonly authType?: string;
  readonly at: number;
  readonly outcome: ModelObservationOutcome;
  readonly durationMs: number;
  readonly usage?: GenerateContentResponseUsageMetadata;
  readonly ttftMs?: number;
  readonly generationMs?: number;
  readonly failureKind: ModelObservationFailure | null;
  readonly statusCode: number | null;
  readonly backoffRetryOrdinal: number;
}

// 【補足】観測の送り先。sessionId が一致する呼び出しだけが観測対象になる。
// observe は観測レコードの受け取り、observationFailed は observe 自体が例外を投げたときの通知先。
export interface ModelObservationScope {
  readonly sessionId: string;
  readonly source: ModelObservationSource;
  readonly observe: (observation: ModelInvocationObservation) => void;
  readonly observationFailed: () => void;
}

// 【補足】AsyncLocalStorage は Node.js の「非同期コンテキスト版 ThreadLocal」。
// run(store, fn) の中で開始された同期/非同期処理（await の先や Promise コールバック含む）からは
// getStore() で同じ store が取得できる。Java の ThreadLocal はスレッド単位だが、
// こちらは非同期の呼び出しチェーン単位で値が引き継がれる点が異なる。
const scopes = new AsyncLocalStorage<ModelObservationScope>();

// 【補足】scope を有効にした状態で run を実行し、その戻り値（Promise でも可）をそのまま返す。
// run 内で行われたモデル呼び出しが scope.observe に報告される。
export function withModelObservationScope<T>(
  scope: ModelObservationScope,
  run: () => T,
): T {
  return scopes.run(scope, run);
}

// 【補足】既存スコープの source だけを差し替えて run を実行する（スプレッド構文 `{ ...scope, source }` で
// 浅いコピーを作り、元のスコープは変更しない）。スコープが無ければ観測不要なので素通しで run() する。
export function withModelObservationSource<T>(
  source: ModelObservationSource,
  run: () => T,
): T {
  const scope = scopes.getStore();
  return scope ? scopes.run({ ...scope, source }, run) : run();
}

// 【補足】数値を「0 以上・安全な整数範囲内の整数」に丸める。NaN/Infinity は 0 にする。
// 時刻差がマイナスになる、計測値が壊れている等の異常値を記録に混入させないための防御。
function count(value: number): number {
  return Number.isFinite(value)
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.round(value)))
    : 0;
}

/** One invocation owns this closure, including an iterator never consumed. （1 回の呼び出しがこのクロージャを専有する。一度も消費されないイテレーター（ストリーム）の場合も含む。） */
// 【補足】モデル呼び出し 1 回分の観測を開始し、{ finish, update, touchStream } を返す。
// 現在のスコープが無い、または sessionId が一致しない場合は undefined を返す（呼び出し側は
// `observation?.finish(...)` のようにオプショナルチェーンで安全に無視できる）。
// 使い方の流れ（loggingContentGenerator.ts）:
//   1. 呼び出し開始時に本関数を呼ぶ
//   2. ストリーミング中はチャンク受信ごとに touchStream() でタイムアウトを延長し、update() で使用量を反映
//   3. 成功/エラー/キャンセルのいずれかで finish() を呼ぶ（2 回目以降の finish は無視される）
// 状態（ended, usage など）はクラスではなくクロージャ変数で保持している。
export function startModelInvocationObservation(input: {
  sessionId: string;
  executionId: string;
  model: string;
  authType?: string;
  startedAt: number;
  retryAttempt: number;
}) {
  const scope = scopes.getStore();
  if (!scope || scope.sessionId !== input.sessionId) return undefined;
  let ended = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let usage: GenerateContentResponseUsageMetadata | undefined;
  let model = input.model;
  let ttftMs: number | undefined;
  let generationMs: number | undefined;
  // 【補足】observe が例外を投げた場合に observationFailed を呼ぶ。こちらも例外を握りつぶし、
  // 観測処理の失敗が本来の LLM 呼び出しを壊さないようにする。
  const failed = () => {
    try {
      scope.observationFailed();
    } catch {
      // Observation cannot fail a provider invocation.
      // 観測の失敗によってプロバイダー呼び出しを失敗させてはならない。
    }
  };
  // 【補足】観測を確定して scope.observe に送る。ended フラグで一度きりの実行を保証する
  // （ストリーム中断とエラーが重なって二重に呼ばれても記録は 1 件）。
  const finish = (outcome: ModelObservationOutcome, error?: unknown) => {
    if (ended) return;
    ended = true;
    if (timer) clearTimeout(timer);
    const status = error === undefined ? undefined : getErrorStatus(error);
    const statusCode =
      typeof status === 'number' && status >= 100 && status <= 599
        ? status
        : null;
    const errorType = error === undefined ? '' : getErrorType(error);
    // 【補足】失敗分類の判定順（ネストした三項演算子）:
    //   1. outcome が 'error' 以外 → null
    //   2. 有効な HTTP ステータスがある → 'http'
    //   3. エラー型名に timeout を含む → 'timeout'
    //   4. network/fetch/connect/socket/transport を含む → 'transport'
    //   5. それ以外 → 'other'
    // 正規表現の `iu` フラグは大文字小文字無視（i）と Unicode モード（u）。
    const failureKind: ModelObservationFailure | null =
      outcome !== 'error'
        ? null
        : statusCode !== null
          ? 'http'
          : /timeout/iu.test(errorType)
            ? 'timeout'
            : /network|fetch|connect|socket|transport/iu.test(errorType)
              ? 'transport'
              : 'other';
    try {
      scope.observe({
        executionId: input.executionId,
        source: scope.source,
        model,
        authType: input.authType,
        at: count(Date.now()),
        outcome,
        durationMs: count(Date.now() - input.startedAt),
        // 【補足】`...(cond ? { key } : {})` は「値があるときだけプロパティを追加する」イディオム。
        // undefined のキーをオブジェクトに残さないためで、readonly な任意プロパティと相性が良い。
        ...(usage ? { usage } : {}),
        ...(ttftMs === undefined ? {} : { ttftMs }),
        ...(generationMs === undefined ? {} : { generationMs }),
        failureKind,
        statusCode,
        // 【補足】retryAttempt は 1 始まりの試行番号なので、1 を引いて「リトライ回数（初回=0）」に変換する。
        backoffRetryOrdinal: count(input.retryAttempt - 1),
      });
    } catch {
      failed();
    }
  };
  return {
    finish,
    // 【補足】途中経過の反映。使用量（usage）は既知のトークン数キーのうち「0 以上の安全な整数」だけを
    // コピーし、プロバイダー由来の想定外フィールドや不正値を除外する。reportedModel はプロバイダーが
    // 実際に応答したモデル名（エイリアス解決後など）で上書きするためのもの。
    update(
      reportedUsage?: GenerateContentResponseUsageMetadata,
      reportedModel?: string,
      timing?: { ttftMs?: number; generationMs?: number },
    ) {
      if (ended) return;
      if (reportedUsage) {
        usage = {};
        for (const key of [
          'promptTokenCount',
          'candidatesTokenCount',
          'totalTokenCount',
          'cachedContentTokenCount',
          'thoughtsTokenCount',
        ] as const) {
          const value = reportedUsage[key];
          if (
            typeof value === 'number' &&
            Number.isSafeInteger(value) &&
            value >= 0
          )
            usage[key] = value;
        }
      }
      if (reportedModel) model = reportedModel;
      if (timing?.ttftMs !== undefined) ttftMs = count(timing.ttftMs);
      if (timing?.generationMs !== undefined)
        generationMs = count(timing.generationMs);
    },
    // 【補足】ストリームの生存確認（ウォッチドッグ）。呼ばれるたびに 5 分のタイマーを張り直し、
    // 5 分間チャンクが来ない（＝利用者がイテレーターを放置した等）場合は 'interrupted' で確定させる。
    // timer.unref() により、このタイマーだけが残っていても Node.js プロセスの終了を妨げない。
    touchStream() {
      if (ended) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => finish('interrupted'), 5 * 60_000);
      timer.unref();
    },
  };
}
