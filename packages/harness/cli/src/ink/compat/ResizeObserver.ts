/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import type { DOMElement } from '../dom.js';

// 【補足】このファイルの役割: ブラウザーの ResizeObserver API を真似た、端末 UI（Ink）向けの要素サイズ監視。
// Ink は React 要素を Yoga（Flexbox レイアウトエンジン）で配置する。レイアウト計算後に ink.tsx が
// triggerResizeObservers() を呼び、サイズが変わった要素の監視者へ ResizeObserverEntry を通知する。
// 通知は queueMicrotask で遅延させるが、ink.tsx のフレームごとのループからは flushResizeObserversSync() で
// 描画前に同期的に配信する。ink/index.ts から公開され、UI 側（例: src/ui/components/shared/MaxSizedBox.tsx）が
// 文字列の長さを自前で測らずにレイアウト結果のサイズを受け取るために使う。
// 【補足】GMN は Gemini CLI（google-gemini/gemini-cli）が使う Ink フォークを指す略称と思われる【推測】。

export type ResizeObserverCallback = (
  entries: ResizeObserverEntry[],
  observer: ResizeObserver,
) => void;

/**
 * An entry describing a single observed element's new size, mirroring the
 * shape used by GMN's ink `ResizeObserverEntry`.
 */
// 監視対象の一つの要素について新しいサイズを表す項目。
// GMN の Ink の ResizeObserverEntry と同じ形を使う。
// 【補足】contentRect は Yoga が計算した幅・高さ（端末のセル数、整数に丸めた値）。
export class ResizeObserverEntry {
  readonly target: DOMElement;
  readonly contentRect: { width: number; height: number };

  constructor(
    target: DOMElement,
    contentRect: { width: number; height: number },
  ) {
    this.target = target;
    this.contentRect = contentRect;
  }
}

// Global registry of all active ResizeObserver instances.
// triggerResizeObservers() iterates this set after yoga layout to fire callbacks.
// 有効なすべての ResizeObserver を登録する共有の集合。
// Yoga のレイアウト計算の後、triggerResizeObservers() が巡回してコールバックを実行する。
const activeObservers = new Set<ResizeObserver>();

// ---- Deferred notification queue ----
// Callbacks are NOT fired synchronously inside resetAfterCommit (React's commit
// phase).  Instead we collect size-change entries during a synchronous
// yoga-measurement pass and flush the actual callbacks via queueMicrotask.
//
// This breaks the infinite loop:
//   commit → yoga → ResizeObserver.setState → commit → yoga → …
// that caused "Maximum update depth exceeded" in dev mode.
// 通知は遅延キューで扱い、React のコミット中の resetAfterCommit から同期的にコールバックを呼ばない。
// 同期的な Yoga の計測中は寸法の変更だけを集め、実際のコールバックは queueMicrotask で呼ぶ。
// これによりコミット、Yoga、ResizeObserver の setState、再コミットという循環を断ち、開発モードでの更新回数超過を防ぐ。
let pendingNotifications: Array<{
  observer: ResizeObserver;
  entries: ResizeObserverEntry[];
}> = [];
let microtaskScheduled = false;

function flushPendingNotifications(): void {
  microtaskScheduled = false;
  const batch = pendingNotifications;
  pendingNotifications = [];
  for (const { observer, entries } of batch) {
    // Guard: observer may have been disconnected between collect and flush.
    // 変更を集めてから通知するまでの間に監視が解除された場合に備える。
    if (activeObservers.has(observer)) {
      observer._fireCallback(entries);
    }
  }
}

/**
 * Run any collected notifications now instead of on the microtask queue.
 *
 * Layout moved from commit time to frame time. The microtask that normally
 * delivers these callbacks used to run before the frame was painted; after the
 * move it would run after, leaving observers like Scrollable a frame behind.
 * Ink's per-frame settle loop calls this so they keep their pre-paint timing,
 * and the loop's pass cap still bounds the commit→layout→setState recursion the
 * deferral was introduced to break.
 */
// キューに集めた通知をマイクロタスクまで待たず今処理する。
// レイアウト計算をコミット時からフレーム描画時に移したため、以前は描画前だった通知が描画後になり、Scrollable などの監視先が 1 フレーム遅れる。
// Ink がフレームごとに状態を落ち着かせるループからここを呼び、描画前のタイミングを維持する。
// ループの回数制限で、もともと遅延処理で防いでいたコミット、レイアウト、setState の再帰にも上限がかかる。
export function flushResizeObserversSync(): void {
  if (pendingNotifications.length === 0) return;
  flushPendingNotifications();
}

/**
 * Walk all active ResizeObserver instances, compare each observed element's
 * current yoga-computed size against the last-reported size, and **defer**
 * callbacks to a microtask so setState calls don't re-enter React's commit
 * phase.
 *
 * Call this after yoga layout is computed (e.g. after calculateLayout()).
 */
// 有効な ResizeObserver を巡回し、各要素の現在の Yoga 計測値を直前に通知したサイズと比較する。
// setState が React のコミットに再入しないようコールバックはマイクロタスクに遅らせる。
// calculateLayout() などでレイアウトを計算した後に呼ぶ。
export function triggerResizeObservers(): void {
  for (const observer of activeObservers) {
    observer._collectChanges();
  }
  if (pendingNotifications.length > 0 && !microtaskScheduled) {
    microtaskScheduled = true;
    queueMicrotask(flushPendingNotifications);
  }
}

/**
 * Compat shim for GMN ink's `ResizeObserver` class.
 *
 * Mirrors the browser ResizeObserver API, observing `DOMElement` nodes and
 * calling back with `ResizeObserverEntry[]` whenever a node's yoga-computed
 * layout size changes. Triggering is done by `triggerResizeObservers()`,
 * called from the ink render pipeline after yoga layout.
 */
// GMN の Ink の ResizeObserver に合わせた互換実装。
// ブラウザーと同様の API で DOMElement を監視し、Yoga で計算したサイズが変わると ResizeObserverEntry の配列をコールバックに渡す。
// Ink の描画処理がレイアウト計算後に triggerResizeObservers() を呼んで通知を始める。
export default class ResizeObserver {
  private readonly callback: ResizeObserverCallback;
  private readonly observedElements: Set<DOMElement>;
  // Track last-reported sizes to detect changes
  // 変更を検出できるよう、前回通知したサイズを覚えておく。
  private readonly lastSizes: Map<
    DOMElement,
    { width: number; height: number }
  >;

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    this.observedElements = new Set();
    this.lastSizes = new Map();
    activeObservers.add(this);
  }

  // 【補足】observe / unobserve / disconnect はブラウザー API と同じ意味。disconnect は全監視を外し、
  // グローバル集合 activeObservers からも自分を取り除く（以後 triggerResizeObservers の対象外になる）。
  observe(element: DOMElement): void {
    this.observedElements.add(element);
  }

  unobserve(element: DOMElement): void {
    this.observedElements.delete(element);
    this.lastSizes.delete(element);
  }

  disconnect(): void {
    this.observedElements.clear();
    this.lastSizes.clear();
    activeObservers.delete(this);
  }

  /**
   * Called internally by the render pipeline to notify this observer of
   * layout changes. Not part of the public API but mirrors the GMN ink
   * internal method so the renderer can call it when ready.
   */
  // レイアウト変更を監視器に知らせるため描画処理が内部で呼ぶ。
  // 公開 API には含めず、描画側が準備できた時点で呼べるよう GMN の Ink の内部メソッドに合わせる。
  internalTrigger(entries: ResizeObserverEntry[]): void {
    if (entries.length > 0) {
      this.callback(entries, this);
    }
  }

  /**
   * Fire the observer callback directly.  Used by the deferred flush.
   */
  // 監視器のコールバックを直接実行する。
  // 保留した通知をまとめて配信するときに使う。
  _fireCallback(entries: ResizeObserverEntry[]): void {
    if (entries.length > 0) {
      this.callback(entries, this);
    }
  }

  /**
   * Synchronously read yoga-computed sizes for all observed elements, compare
   * against cached values, and queue any changes into `pendingNotifications`.
   * The actual callback is fired later by `flushPendingNotifications()`.
   *
   * Called by triggerResizeObservers() from the render pipeline.
   */
  // 監視する全要素の Yoga 計測値を同期的に読み取り、キャッシュと異なる項目を pendingNotifications に入れる。
  // 実際のコールバックは後で flushPendingNotifications() が実行する。
  // 描画処理の triggerResizeObservers() から呼ぶ。
  _collectChanges(): void {
    const entries: ResizeObserverEntry[] = [];

    for (const element of this.observedElements) {
      const yogaNode = element.yogaNode;
      if (!yogaNode) continue;

      const width = Math.round(yogaNode.getComputedWidth());
      const height = Math.round(yogaNode.getComputedHeight());

      // Check for valid dimensions
      // 寸法が有効か確認する。
      if (!Number.isFinite(width) || !Number.isFinite(height)) continue;

      const last = this.lastSizes.get(element);
      if (!last || last.width !== width || last.height !== height) {
        this.lastSizes.set(element, { width, height });
        entries.push(new ResizeObserverEntry(element, { width, height }));
      }
    }

    if (entries.length > 0) {
      pendingNotifications.push({ observer: this, entries });
    }
  }
}
