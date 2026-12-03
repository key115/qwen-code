/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import {
  CoreEvent,
  coreEvents,
  type CompressionProgressPayload,
} from '@qwen-code/core';
import type { CompressionProgressView } from '../contexts/UIStateContext.js';
import { getCompressionModelRequestFailureText } from '../../utils/compressionFailureText.js';

// 【補足】このファイルの役割: 会話履歴の圧縮（compaction: 長くなった会話を LLM に要約させてトークン数を減らす処理）の
// 進捗を、画面に表示する進捗バー用の状態（CompressionProgressView: 段階・ラベル・パーセント・色調）に変換するフック。
// - core が発行する CoreEvent.CompressionProgress イベント（starting → summarizing → post_processing → done / failed）を購読する。
// - 呼び出し元: packages/harness/cli/src/ui/AppContainer.tsx（useCompressionProgress(config.getSessionId())）。
// - 表示上の工夫:
//   1. すぐ終わる圧縮で一瞬だけバーが出てちらつかないよう、SHOW_DELAY_MS（200ms）待ってから表示する。
//   2. 要約中は進み具合が分からないので、時間経過で上限（75%）にゆっくり近づく曲線で疑似的に進める。
//   3. 後処理・完了の段階では、目標値まで一定時間かけて滑らかに増やす（tween）。
//   4. パーセントは後戻りさせない。完了後は少し表示を維持してから消す。

// 【補足】各種の時間（ms）とパーセントの定数。SUMMARIZING_TIME_CONSTANT_SECONDS は要約中の疑似進捗曲線の時定数
// （約 35 秒で 8%→75% の約 63% 地点まで進む）。
const SHOW_DELAY_MS = 200;
const COMPLETE_HOLD_MS = 400;
const FAILURE_HOLD_MS = 1_500;
const SUMMARIZING_ANIMATION_INTERVAL_MS = 250;
const STAGE_TWEEN_INTERVAL_MS = 50;
const POST_PROCESSING_TWEEN_MS = 700;
const DONE_TWEEN_MS = 1_000;
const SUMMARIZING_START = 8;
const SUMMARIZING_SOFT_CEILING = 75;
const SUMMARIZING_TIME_CONSTANT_SECONDS = 35;

// 【補足】段階ごとの既定の表示内容。`Record<K, V>` はキー K から値 V への対応表の型（Java の Map<K, V> を
// オブジェクトリテラルで書くイメージ）。`Omit<T, 'stage'>` は T から stage プロパティを除いた型。
const STAGE_VIEWS: Record<
  CompressionProgressPayload['stage'],
  Omit<CompressionProgressView, 'stage'>
> = {
  starting: { label: 'Compacting conversation…', percent: 2, tone: 'active' },
  summarizing: {
    label: 'Compacting conversation…',
    percent: SUMMARIZING_START,
    tone: 'active',
  },
  post_processing: {
    label: 'Applying compacted context…',
    percent: 90,
    tone: 'active',
  },
  done: { label: 'Applying compacted context…', percent: 100, tone: 'active' },
  failed: {
    label: 'Conversation compaction failed',
    percent: 100,
    tone: 'warning',
  },
};

function viewForPayload(
  payload: CompressionProgressPayload,
): CompressionProgressView {
  const view = { stage: payload.stage, ...STAGE_VIEWS[payload.stage] };
  if (payload.stage === 'failed' && payload.displayErrorCode !== undefined) {
    view.label = getCompressionModelRequestFailureText(payload);
  }
  return view;
}

/** Keep the displayed percent monotonic — never let a new stage regress it. */
// 新しい段階に入っても表示中の進捗率が後戻りしないようにする。
function clampBackward(next: number, previous: number | undefined): number {
  return Math.min(next, previous ?? next);
}

/**
 * Projects main-thread compression events into a small TUI-only progress
 * model. Percentages are phase progress, never token usage.
 */
// メインスレッドの圧縮イベントを、TUI のみに使う小さな進捗モデルに変換する。
// パーセントは処理段階の進捗で、トークンの使用率ではない。
export function useCompressionProgress(
  sessionScopeId: string,
): CompressionProgressView | null {
  const [view, setView] = useState<CompressionProgressView | null>(null);
  const latestViewRef = useRef<CompressionProgressView | null>(null);
  const visibleRef = useRef(false);
  const showTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 【補足】イベント購読のエフェクト。セッション（sessionScopeId）が変わったら状態をリセットして購読し直す。
  // ref の役割: latestViewRef = 最新の表示内容（タイマーのコールバックから参照するため）、
  // visibleRef = すでに画面に表示しているか、showTimerRef / clearTimerRef = 表示開始・消去の遅延タイマー。
  useEffect(() => {
    latestViewRef.current = null;
    visibleRef.current = false;
    setView(null);

    const cancelShowTimer = () => {
      if (showTimerRef.current) {
        clearTimeout(showTimerRef.current);
        showTimerRef.current = null;
      }
    };
    const cancelClearTimer = () => {
      if (clearTimerRef.current) {
        clearTimeout(clearTimerRef.current);
        clearTimerRef.current = null;
      }
    };
    const clearVisibleView = () => {
      latestViewRef.current = null;
      visibleRef.current = false;
      setView(null);
    };

    // 【補足】進捗イベントの処理。他のセッションやサブエージェント側（target !== 'main'）の圧縮は無視する。
    // 段階ごとの分岐: 取り消し → 即消去、done → 表示中なら 100% まで滑らかに進めて少し後に消す、
    // failed → 即表示して 1.5 秒後に消す、それ以外 → 表示中なら更新、未表示なら遅延表示タイマーを仕掛ける。
    const handleProgress = (payload: CompressionProgressPayload) => {
      if (
        payload.sessionScopeId !== sessionScopeId ||
        payload.target !== 'main'
      ) {
        return;
      }

      if (
        payload.stage === 'failed' &&
        payload.failureReason === 'cancelled'
      ) {
        // User cancellation is not a compaction failure. Clear any visible or
        // pending progress immediately while the Abort error continues through
        // the request lifecycle.
        // ユーザーによる中止は圧縮失敗とは扱わない。
        // 表示中または待機中の進捗はすぐ消し、Abort エラーは引き続き要求の処理経路に渡す。
        cancelShowTimer();
        cancelClearTimer();
        clearVisibleView();
        return;
      }

      const previousView = latestViewRef.current;
      const nextView = viewForPayload(payload);
      if (
        previousView &&
        (payload.stage === 'post_processing' || payload.stage === 'done')
      ) {
        nextView.percent = clampBackward(nextView.percent, previousView.percent);
      }
      latestViewRef.current = nextView;
      cancelClearTimer();

      if (payload.stage === 'done') {
        cancelShowTimer();
        if (!visibleRef.current) {
          // Fast compactions are represented by the persistent completion row;
          // avoid flashing a transient 100% panel for a few milliseconds.
          // 素早く終わった圧縮は残り続ける完了行で示し、数ミリ秒だけ 100% のパネルを出してちらつかせない。
          clearVisibleView();
          return;
        }

        setView((current) => {
          const animatedView = {
            ...nextView,
            percent: clampBackward(nextView.percent, current?.percent),
          };
          latestViewRef.current = animatedView;
          return animatedView;
        });
        clearTimerRef.current = setTimeout(
          clearVisibleView,
          DONE_TWEEN_MS + COMPLETE_HOLD_MS,
        );
        return;
      }

      if (payload.stage === 'failed') {
        // Unlike success, failure may not produce a persistent history row.
        // Surface it immediately even if the operation failed within the
        // anti-flicker delay.
        // 成功時と違い、失敗時は履歴行が残らない場合がある。
        // ちらつき防止用の待ち時間内に失敗しても直ちに表示する。
        cancelShowTimer();
        visibleRef.current = true;
        setView(nextView);
        clearTimerRef.current = setTimeout(
          clearVisibleView,
          FAILURE_HOLD_MS,
        );
        return;
      }

      if (visibleRef.current) {
        setView((current) => {
          const animatedView =
            payload.stage === 'post_processing'
              ? {
                  ...nextView,
                  percent: clampBackward(nextView.percent, current?.percent),
                }
              : nextView;
          latestViewRef.current = animatedView;
          return animatedView;
        });
        return;
      }

      if (!showTimerRef.current) {
        showTimerRef.current = setTimeout(() => {
          showTimerRef.current = null;
          const latest = latestViewRef.current;
          if (!latest || latest.stage === 'done' || latest.stage === 'failed') {
            return;
          }
          visibleRef.current = true;
          setView(latest);
        }, SHOW_DELAY_MS);
      }
    };

    coreEvents.on(CoreEvent.CompressionProgress, handleProgress);
    return () => {
      coreEvents.off(CoreEvent.CompressionProgress, handleProgress);
      cancelShowTimer();
      cancelClearTimer();
    };
  }, [sessionScopeId]);

  useEffect(() => {
    if (view?.stage !== 'summarizing') return;

    // The provider exposes no fractional completion for summarization. Use a
    // slow asymptotic curve so short runs still move while long runs never
    // race to the post-processing boundary. The spinner communicates liveness
    // when the rounded percentage holds for several seconds.
    // プロバイダーからは要約の進み具合を割合で得られないため、ゆっくり上限に近づく曲線を使う。
    // 短時間でも表示が進み、長時間かかっても後処理との境界に早く到達しすぎない。
    // 丸めた割合が数秒変わらない間はスピナーで処理中と伝える。
    // 【補足】疑似進捗の式: percent = 8 + (75 - 8) * (1 - e^(-t/35))。t は経過秒数。
    // 例: 10 秒で約 25%、35 秒で約 50%、2 分で約 73% と、75% に漸近して超えない。
    const startedAt = Date.now();

    const interval = setInterval(() => {
      const elapsedSeconds = (Date.now() - startedAt) / 1_000;
      const easedProgress =
        (SUMMARIZING_SOFT_CEILING - SUMMARIZING_START) *
          (1 -
            Math.exp(
              -elapsedSeconds / SUMMARIZING_TIME_CONSTANT_SECONDS,
            ));
      const targetPercent = Math.min(
        SUMMARIZING_SOFT_CEILING - 0.01,
        SUMMARIZING_START + easedProgress,
      );

      setView((current) => {
        if (!current || current.stage !== 'summarizing') return current;
        // Only re-render when the displayed integer percent advances; the
        // asymptotic curve creeps by sub-integer amounts every tick and the
        // spinner already communicates liveness between visible steps.
        // 表示する整数のパーセントが増えたときだけ再描画する。
        // 曲線の値は毎回わずかに増えるが、目に見える変化の間はスピナーで進行中と分かる。
        if (Math.floor(targetPercent) <= Math.floor(current.percent)) {
          return current;
        }
        const nextView = {
          ...current,
          percent: targetPercent,
        };
        latestViewRef.current = nextView;
        return nextView;
      });
    }, SUMMARIZING_ANIMATION_INTERVAL_MS);

    return () => clearInterval(interval);
  }, [view?.stage]);

  // 【補足】post_processing（目標 90%）と done（目標 100%）の段階で、現在値から目標値まで一定時間で線形に増やすアニメーション。
  useEffect(() => {
    const stage = view?.stage;
    if (stage !== 'post_processing' && stage !== 'done') return;

    const targetPercent = STAGE_VIEWS[stage].percent;
    const startPercent = latestViewRef.current?.percent ?? targetPercent;
    if (startPercent >= targetPercent) return;

    const durationMs =
      stage === 'post_processing'
        ? POST_PROCESSING_TWEEN_MS
        : DONE_TWEEN_MS;
    const startedAt = Date.now();
    const interval = setInterval(() => {
      const progress = Math.min(1, (Date.now() - startedAt) / durationMs);
      const nextPercent =
        startPercent + (targetPercent - startPercent) * progress;

      setView((current) => {
        if (!current || current.stage !== stage) return current;
        // Skip ticks that don't advance the displayed integer percent, but
        // always apply the final frame so the bar lands exactly on target.
        // 整数での表示が進まない更新は省くが、バーを目標値に正確に合わせるため最終フレームは必ず適用する。
        if (
          progress < 1 &&
          Math.floor(nextPercent) <= Math.floor(current.percent)
        ) {
          return current;
        }
        const nextView = { ...current, percent: nextPercent };
        latestViewRef.current = nextView;
        return nextView;
      });

      if (progress >= 1) clearInterval(interval);
    }, STAGE_TWEEN_INTERVAL_MS);

    return () => clearInterval(interval);
  }, [view?.stage]);

  return view;
}
