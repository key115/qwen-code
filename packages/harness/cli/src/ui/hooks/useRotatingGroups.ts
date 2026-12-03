/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useEffect, useRef } from 'react';

// 【補足】このファイルの役割: フッター等の「情報行」に複数の情報グループを順番に表示するための、
// インデックス巡回フック 2 種を提供する。
//   - useRotatingGroups: 一定間隔でインデックスを 0→1→…→0 と即時に切り替える。
//   - useCrossfadeRotation: フェードアウト→切り替え→フェードインの演出付きで切り替える（intensity で濃さを返す）。
// 【補足】現時点ではリポジトリ内の本番コードからの呼び出しは見当たらず、テスト（useRotatingGroups.test.tsx）のみが使っている。

/** Default interval between rotations of the info line, in milliseconds. */
// 情報行を次の表示に切り替える間隔の既定値。
// 単位はミリ秒。
export const ROTATING_GROUPS_INTERVAL_MS = 4000;

export interface UseRotatingGroupsOptions {
  /** Milliseconds between rotations. Defaults to {@link ROTATING_GROUPS_INTERVAL_MS}. */
  // 表示の切り替え間隔をミリ秒で指定する。
  // 既定は ROTATING_GROUPS_INTERVAL_MS。
  intervalMs?: number;
  /** When false, rotation is frozen on index 0. Defaults to true. */
  // false なら最初の位置（インデックス 0）で切り替えを止める。
  // 既定は true。
  enabled?: boolean;
  /** When true, rotation is frozen on the current index. Defaults to false. */
  // true なら現在の位置で切り替えを止める。
  // 既定は false。
  paused?: boolean;
}

/**
 * Cycles an index sequentially over `0..groupCount-1` on a fixed interval.
 *
 * The caller is expected to pass the count of already-filtered (non-empty)
 * groups. The returned index is always kept in range, so it is safe to use
 * directly to read from the group array even while the count changes.
 *
 * Rotation is skipped (no timer) when disabled, paused, when there is at most
 * one group, or when the interval is non-positive.
 */
// 固定間隔で 0 から groupCount-1 まで順に巡る。
// 呼び出し側では空のグループを除いた後の件数を渡す。
// 件数が変わっても返す位置は常に範囲内なので、そのまま配列の参照に使える。
// 無効または一時停止中、グループが一つ以下、あるいは間隔が 0 以下の場合はタイマーを作らず、切り替えを省く。
export function useRotatingGroups(
  groupCount: number,
  options?: UseRotatingGroupsOptions,
): number {
  const {
    intervalMs = ROTATING_GROUPS_INTERVAL_MS,
    enabled = true,
    paused = false,
  } =
    options ?? {};
  const [index, setIndex] = useState(0);
  // 【補足】`ReturnType<typeof setInterval>` は「setInterval の戻り値の型」を取り出す書き方。
  // Node.js（Timeout オブジェクト）とブラウザ（number）で型が違うため、環境に依存しない書き方にしている。
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Keep the index in range when the group count shrinks, avoiding a transient
  // out-of-range read / blank frame.
  // 件数が減ったときは位置を範囲内に収め、一瞬の範囲外参照や空白のフレームを避ける。
  useEffect(() => {
    setIndex((prev) => (groupCount === 0 ? 0 : prev % groupCount));
  }, [groupCount]);

  // 【補足】タイマーの張り直し。依存値（件数・間隔・有効/一時停止）が変わるたびに古いタイマーを止めて作り直す。
  useEffect(() => {
    const clear = () => {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
    };
    clear();

    if (!enabled || paused || groupCount <= 1 || intervalMs <= 0) {
      // Disabling freezes on the first group. Pausing keeps the current index.
      // 無効にすると最初のグループで止め、一時停止では現在の位置を保つ。
      if (!enabled) setIndex(0);
      return clear;
    }

    intervalRef.current = setInterval(() => {
      setIndex((prev) => (prev + 1) % groupCount);
    }, intervalMs);

    return clear;
  }, [groupCount, intervalMs, enabled, paused]);

  // 【補足】state の更新（上の範囲補正 effect）は次の描画まで反映されないため、戻り値でも剰余を取って常に範囲内にする。
  return groupCount === 0 ? 0 : index % groupCount;
}

/**
 * Number of intermediate frames rendered for each fade direction. Each frame is
 * a `setIntensity` call, so the consuming component re-renders ~FADE_STEPS times
 * per direction (every `fadeMs / FADE_STEPS` ms, ≈33ms at the defaults). This
 * high-frequency re-render is intentional and strictly bounded to the brief
 * fade window (~2·fadeMs per swap); the hook is fully idle between swaps. Keep
 * this small — raising it multiplies render churn during transitions.
 */
// フェードの各方向で描画する中間フレームの数。
// 各フレームで setIntensity を呼ぶため、利用側は各方向で約 FADE_STEPS 回再描画する。
// 間隔は fadeMs / FADE_STEPS ミリ秒で、既定では約 33 ミリ秒。
// 頻繁に描画するのは切り替え前後の短時間（1 回の切り替えで約 2 × fadeMs）だけで、切り替えの合間にフックは動かない。
// 値を増やすと遷移中の再描画も増えるため、小さく保つ。
const FADE_STEPS = 6;

/** Default duration of a single fade direction (out or in), in milliseconds. */
// フェードアウトまたはフェードインの片方向にかける既定の時間。
// 単位はミリ秒。
export const ROTATING_GROUPS_FADE_MS = 200;

export interface UseCrossfadeRotationOptions extends UseRotatingGroupsOptions {
  /**
   * When true (default), the index change is wrapped in a fade-out → swap →
   * fade-in transition and {@link UseCrossfadeRotationResult.intensity} ramps
   * between 0 and 1. When false the swap is instant and intensity stays at 1.
   */
  // true（既定）なら、フェードアウト後に項目を切り替えてフェードインし、intensity が 0 と 1 の間を変化する。
  // false なら即時に切り替えて強度を 1 に保つ。
  animate?: boolean;
  /** Duration of each fade direction. Defaults to {@link ROTATING_GROUPS_FADE_MS}. */
  // フェードの各方向にかける時間。
  // 既定は ROTATING_GROUPS_FADE_MS。
  fadeMs?: number;
  /**
   * Per-item dwell time (ms), one entry per group. When provided AND its length
   * matches `groupCount`, each group is held for its own duration; otherwise
   * every group uses the single `intervalMs` (fully backward compatible). Pass a
   * memoized array so the effect does not re-run on every render.
   */
  // グループ別の表示時間（ミリ秒）で、グループごとに一つ渡す。
  // 配列の長さが groupCount と一致する場合だけ個別の値を使い、それ以外は従来どおり全グループに intervalMs を使う。
  // 描画のたびにエフェクトを再実行しないよう、メモ化した配列を渡す。
  itemDurations?: number[];
}

export interface UseCrossfadeRotationResult {
  /** Currently displayed group index, always kept in range. */
  // 現在表示しているグループのインデックス。
  // 常に範囲内に保つ。
  index: number;
  /** Visibility in [0, 1]: 1 = fully shown, 0 = faded out (swap point). */
  // 0～1 の表示の濃さ。
  // 1 は完全に表示、0 は完全に消えた切り替え時点。
  intensity: number;
}

/**
 * Like {@link useRotatingGroups} but cross-fades between groups instead of
 * swapping instantly: the current group fades out, the index advances at the
 * darkest point, then the new group fades in. Re-renders only happen during the
 * short transition window; the rest of the interval is idle.
 *
 * The caller maps `intensity` to a color. Disable the animation (instant swap)
 * by passing `animate: false` — typically under a screen reader.
 */
// useRotatingGroups と同様に巡回するが、現在のグループをフェードアウトし、最も暗い時点で位置を進め、新しいグループをフェードインする。
// 再描画は短い遷移中だけで、次の切り替えまでは待機する。
// 呼び出し側で intensity を色に対応させる。
// スクリーンリーダー利用時などは animate に false を渡すと即時に切り替えられる。
export function useCrossfadeRotation(
  groupCount: number,
  options?: UseCrossfadeRotationOptions,
): UseCrossfadeRotationResult {
  const {
    intervalMs = ROTATING_GROUPS_INTERVAL_MS,
    enabled = true,
    paused = false,
    animate = true,
    fadeMs = ROTATING_GROUPS_FADE_MS,
    itemDurations,
  } = options ?? {};
  const [index, setIndex] = useState(0);
  const [intensity, setIntensity] = useState(1);
  // Live index for the timing closure, so per-item hold reads the current group
  // without re-running the rotation effect on every index change.
  // 時間を管理するクロージャから現在の位置を参照する。
  // 位置が変わるたびにエフェクトを再実行せず、表示中のグループ固有の待ち時間を読み取れる。
  const indexRef = useRef(0);

  // Serialize itemDurations for a stable effect dependency.
  // itemDurations を直列化し、エフェクトの依存値を安定させる。
  const durationsKey =
    itemDurations && itemDurations.length === groupCount
      ? itemDurations.join(',')
      : '';

  // Keep the index in range when the group count shrinks.
  // グループ数が減った場合も位置を範囲内に保つ。
  useEffect(() => {
    setIndex((prev) => {
      const next = groupCount === 0 ? 0 : prev % groupCount;
      indexRef.current = next;
      return next;
    });
  }, [groupCount]);

  useEffect(() => {
    setIntensity(1);
    if (!enabled || paused || groupCount <= 1 || intervalMs <= 0) {
      // Disabling rotation freezes on the first group, per the hook contract —
      // reset so a runtime toggle doesn't leave us parked on a later item.
      // Pausing is different: it freezes on the current group.
      // 切り替えを無効にすると、フックの取り決めどおり最初のグループで止める。
      // 実行中に無効にしても後ろの項目で止まらないようリセットする。
      // 一時停止の場合は現在のグループを保持する。
      if (!enabled) {
        setIndex(0);
        indexRef.current = 0;
      }
      return;
    }

    // The cycle is a strictly sequential chain (hold → fade-out frames → swap →
    // fade-in frames → hold …), so at most ONE timer is ever pending. A single
    // handle therefore suffices — no Set bookkeeping needed. The `cancelled`
    // guard lives in one place (here, after the timer fires but before the
    // callback runs): a timer that fired just as cleanup ran still no-ops, so
    // there is never a setIntensity after unmount nor a stray extra frame.
    // 表示時間の待機、フェードアウト、項目の切り替え、フェードイン、再び待機という処理は必ず順番に実行する。
    // 同時に待機するタイマーは最大一つなので、ハンドル一つで管理できる。
    // タイマー発火後、コールバックの実行前の一か所で cancelled を確認し、後片付けと同時に発火しても何もしない。
    // アンマウント後の setIntensity や余分なフレームを防げる。
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const later = (fn: () => void, ms: number) => {
      timer = setTimeout(() => {
        timer = null;
        if (cancelled) return;
        fn();
      }, ms);
    };

    const willAnimate = animate && fadeMs > 0;
    const stepMs = willAnimate ? fadeMs / FADE_STEPS : 0;
    // Dwell time of the group currently shown — per-item when itemDurations
    // matches groupCount, else the single intervalMs.
    // 表示中のグループの待ち時間。
    // itemDurations の件数が groupCount に一致すれば個別値を、それ以外は共通の intervalMs を使う。
    const usePerItem = !!itemDurations && itemDurations.length === groupCount;
    const durationFor = (i: number): number => {
      if (usePerItem && itemDurations) {
        const d = itemDurations[i];
        if (typeof d === 'number' && d > 0) return d;
      }
      return intervalMs;
    };
    // 【補足】アニメーションありの場合、1 グループの表示時間 = 静止表示（hold）+ フェードアウト + フェードイン。
    // 例: 表示時間 4000ms・fadeMs 200ms なら hold は 3600ms になり、全体の周期は表示時間どおりに保たれる。
    const holdFor = (i: number): number =>
      Math.max(0, durationFor(i) - (willAnimate ? 2 * fadeMs : 0));
    const advance = () =>
      setIndex((prev) => {
        const next = (prev + 1) % groupCount;
        indexRef.current = next;
        return next;
      });

    // `runCycle` and the fade `tick`s only ever re-enter via `later`, whose
    // single cancelled-guard covers them — no per-callback guard needed.
    // runCycle と各フェードの tick は常に later 経由で再び呼ばれ、そこで一度中止の有無を確認するので、個々のコールバックに同じ確認は要らない。
    // 【補足】1 周期の流れ（アニメーションあり）:
    //   1. runCycle: 現在のグループを holdFor() ミリ秒そのまま表示し、fadeOut を予約する。
    //   2. fadeOut: stepMs ごとに intensity を 1 → 0 へ FADE_STEPS 段階で下げ、0 になったら advance() で次のグループへ。
    //   3. fadeIn: 同様に intensity を 0 → 1 へ上げ、1 になったら runCycle に戻る。
    // アニメーションなしの場合は、表示時間待って advance() → runCycle を繰り返すだけ。
    // すべて setTimeout の連鎖（setInterval ではない）なので、グループごとに異なる待ち時間を扱える。
    const runCycle = () => {
      if (!willAnimate) {
        later(() => {
          advance();
          runCycle();
        }, durationFor(indexRef.current));
        return;
      }
      later(fadeOut, holdFor(indexRef.current));
    };

    const fadeOut = () => {
      let step = 0;
      const tick = () => {
        step += 1;
        setIntensity(Math.max(0, 1 - step / FADE_STEPS));
        if (step < FADE_STEPS) {
          later(tick, stepMs);
        } else {
          advance();
          fadeIn();
        }
      };
      later(tick, stepMs);
    };

    const fadeIn = () => {
      let step = 0;
      const tick = () => {
        step += 1;
        setIntensity(Math.min(1, step / FADE_STEPS));
        if (step < FADE_STEPS) {
          later(tick, stepMs);
        } else {
          setIntensity(1);
          runCycle();
        }
      };
      later(tick, stepMs);
    };

    runCycle();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
    // itemDurations is intentionally tracked via durationsKey (serialized) to
    // avoid re-running on a new-but-equal array identity each render.
    // 毎回同じ内容の新しい配列が渡ってもエフェクトを再実行しないよう、itemDurations はあえて直列化した durationsKey で追跡する。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groupCount, intervalMs, enabled, paused, animate, fadeMs, durationsKey]);

  return { index: groupCount === 0 ? 0 : index % groupCount, intensity };
}
