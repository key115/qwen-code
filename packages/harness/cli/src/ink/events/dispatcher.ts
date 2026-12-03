/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: ブラウザーの DOM イベントと同じ「キャプチャー → ターゲット →
// バブリング」の 3 段階でイベントを Ink のノード木に配信する Dispatcher クラス。
// あわせて、React の更新優先度（どのイベント由来の更新を同期的に処理するか）を決める状態を持つ。
// インスタンスは reconciler.ts でモジュール単位に 1 つ作られ（`export const dispatcher`）、
// React のホスト設定（host config）の getCurrentUpdatePriority / resolveUpdatePriority /
// resolveEventType / resolveEventTimeStamp がその状態を読む。
// 【補足】現時点でこのフォーク内から dispatchDiscrete() / dispatchContinuous() を呼ぶ箇所は
// 見当たらず、discreteUpdates を注入するコードも無い。キー入力は主に events/emitter.ts の
// EventEmitter 経由（'input' イベント）で配信されている。
// 次行の `/// <reference>` は Ink 独自 JSX 要素の型宣言（../types.d.ts）を読み込む指令。
/// <reference path="../types.d.ts" />
import {
  ContinuousEventPriority,
  DefaultEventPriority,
  DiscreteEventPriority,
  NoEventPriority,
} from 'react-reconciler/constants.js';
import { logError } from '../stubs/log.js';
import { HANDLER_FOR_EVENT } from './event-handlers.js';
import type { EventTarget, TerminalEvent } from './terminal-event.js';

// --

// 【補足】配信キューの 1 要素。どのノードのどのハンドラーを、どの段階（phase）で呼ぶか。
// phase は文字列リテラルのユニオン型で、取り得る値を 3 つに限定している。
type DispatchListener = {
  node: EventTarget;
  handler: (event: TerminalEvent) => void;
  phase: 'capturing' | 'at_target' | 'bubbling';
};

// 【補足】ノードに登録されたハンドラーを取り出す。reconciler.ts が props の onKeyDown などを
// node._eventHandlers に保存しており、HANDLER_FOR_EVENT（event-handlers.ts）でイベント種別から
// props 名を引いて参照する。
function getHandler(
  node: EventTarget,
  eventType: string,
  capture: boolean,
): ((event: TerminalEvent) => void) | undefined {
  const handlers = node._eventHandlers;
  if (!handlers) return undefined;

  const mapping = HANDLER_FOR_EVENT[eventType];
  if (!mapping) return undefined;

  const propName = capture ? mapping.capture : mapping.bubble;
  if (!propName) return undefined;

  return handlers[propName] as ((event: TerminalEvent) => void) | undefined;
}

/**
 * Collect all listeners for an event in dispatch order.
 *
 * Uses react-dom's two-phase accumulation pattern:
 * - Walk from target to root
 * - Capture handlers are prepended (unshift) → root-first
 * - Bubble handlers are appended (push) → target-first
 *
 * Result: [root-cap, ..., parent-cap, target-cap, target-bub, parent-bub, ..., root-bub]
 */
// あるイベントのリスナーを配信順にすべて集める。
// react-dom の 2 段階蓄積パターンを使う:
// - 対象（target）からルートへたどる。
// - キャプチャー用ハンドラーは先頭に追加（unshift）→ ルートに近いものが先。
// - バブリング用ハンドラーは末尾に追加（push）→ 対象に近いものが先。
// 結果: [root-cap, ..., parent-cap, target-cap, target-bub, parent-bub, ..., root-bub]
// 【補足】event.bubbles が false のイベント（例: focus/blur）では、バブリング用ハンドラーは
// 対象ノード自身のものだけが呼ばれる。
function collectListeners(
  target: EventTarget,
  event: TerminalEvent,
): DispatchListener[] {
  const listeners: DispatchListener[] = [];

  let node: EventTarget | undefined = target;
  while (node) {
    const isTarget = node === target;

    const captureHandler = getHandler(node, event.type, true);
    const bubbleHandler = getHandler(node, event.type, false);

    if (captureHandler) {
      listeners.unshift({
        node,
        handler: captureHandler,
        phase: isTarget ? 'at_target' : 'capturing',
      });
    }

    if (bubbleHandler && (event.bubbles || isTarget)) {
      listeners.push({
        node,
        handler: bubbleHandler,
        phase: isTarget ? 'at_target' : 'bubbling',
      });
    }

    node = node.parentNode;
  }

  return listeners;
}

/**
 * Execute collected listeners with propagation control.
 *
 * Before each handler, calls event._prepareForTarget(node) so event
 * subclasses can do per-node setup.
 */
// 登録済みのリスナーを伝播を制御しながら実行する。
// 各ハンドラーの前に event._prepareForTarget(node) を呼び、イベントの派生クラスがノード固有の準備をできるようにする。
function processDispatchQueue(
  listeners: DispatchListener[],
  event: TerminalEvent,
): void {
  let previousNode: EventTarget | undefined;

  for (const { node, handler, phase } of listeners) {
    if (event._isImmediatePropagationStopped()) {
      break;
    }

    // 【補足】stopPropagation() は「同じノードの残りのハンドラーは呼ぶが、次のノードへは進まない」、
    // stopImmediatePropagation() は「その場で全停止」。DOM 仕様と同じ違いを 2 つの判定で表している。
    if (event._isPropagationStopped() && node !== previousNode) {
      break;
    }

    event._setEventPhase(phase);
    event._setCurrentTarget(node);
    event._prepareForTarget(node);

    // 【補足】1 つのハンドラーの例外で他のハンドラーや描画ループが止まらないよう、ログだけ出して続行する。
    try {
      handler(event);
    } catch (error) {
      logError(error);
    }

    previousNode = node;
  }
}

// --

/**
 * Map terminal event types to React scheduling priorities.
 * Mirrors react-dom's getEventPriority() switch.
 */
// 端末イベントの種類と React のスケジューリング優先度を対応付ける。
// react-dom の getEventPriority() の分岐に合わせる。
// 【補足】React 18 以降の並行レンダリング（concurrent rendering）では更新に優先度があり、
// Discrete（キー入力など、即座に同期処理）> Continuous（リサイズ等の連続イベント）> Default の順。
// `as number` は react-reconciler の定数の型を number として扱うための型アサーション。
function getEventPriority(eventType: string): number {
  switch (eventType) {
    case 'keydown':
    case 'keyup':
    case 'click':
    case 'focus':
    case 'blur':
    case 'paste':
      return DiscreteEventPriority as number;
    case 'resize':
    case 'scroll':
    case 'mousemove':
      return ContinuousEventPriority as number;
    default:
      return DefaultEventPriority as number;
  }
}

// --

// 【補足】react-reconciler の discreteUpdates(fn, a, b, c, d) の型。<A, B> はジェネリック関数の型引数。
// fn を「離散イベント優先度」で実行し、その中で発生した state 更新を同期的に反映させる。
type DiscreteUpdates = <A, B>(
  fn: (a: A, b: B) => boolean,
  a: A,
  b: B,
  c: undefined,
  d: undefined,
) => boolean;

/**
 * Owns event dispatch state and the capture/bubble dispatch loop.
 *
 * The reconciler host config reads currentEvent and currentUpdatePriority
 * to implement resolveUpdatePriority, resolveEventType, and
 * resolveEventTimeStamp — mirroring how react-dom's host config reads
 * ReactDOMSharedInternals and window.event.
 *
 * discreteUpdates is injected after construction (by InkReconciler)
 * to break the import cycle.
 */
// イベント配信の状態とキャプチャー・バブリングのループを管理する。
// リコンサイラーのホスト設定は currentEvent と currentUpdatePriority を読み、resolveUpdatePriority、resolveEventType、resolveEventTimeStamp を実装する。
// react-dom が ReactDOMSharedInternals と window.event を読む構造に合わせる。
// 循環インポートを断つため discreteUpdates は構築後に InkReconciler が渡す。
export class Dispatcher {
  currentEvent: TerminalEvent | null = null;
  currentUpdatePriority: number = DefaultEventPriority as number;
  discreteUpdates: DiscreteUpdates | null = null;

  /**
   * Infer event priority from the currently-dispatching event.
   * Called by the reconciler host config's resolveUpdatePriority
   * when no explicit priority has been set.
   */
  // 現在配信中のイベントから優先度を求める。
  // 明示的な優先度がないとき、リコンサイラーのホスト設定の resolveUpdatePriority から呼ぶ。
  resolveEventPriority(): number {
    if (this.currentUpdatePriority !== (NoEventPriority as number)) {
      return this.currentUpdatePriority;
    }
    if (this.currentEvent) {
      return getEventPriority(this.currentEvent.type);
    }
    return DefaultEventPriority as number;
  }

  /**
   * Dispatch an event through capture and bubble phases.
   * Returns true if preventDefault() was NOT called.
   */
  // キャプチャーとバブリングの両段階でイベントを配信する。
  // preventDefault() が呼ばれなかったときに true を返す。
  dispatch(target: EventTarget, event: TerminalEvent): boolean {
    // 【補足】配信中のイベントを currentEvent に置き、finally で必ず元に戻す（入れ子の配信にも対応）。
    const previousEvent = this.currentEvent;
    this.currentEvent = event;
    try {
      event._setTarget(target);

      const listeners = collectListeners(target, event);
      processDispatchQueue(listeners, event);

      event._setEventPhase('none');
      event._setCurrentTarget(null);

      return !event.defaultPrevented;
    } finally {
      this.currentEvent = previousEvent;
    }
  }

  /**
   * Dispatch with discrete (sync) priority.
   * For user-initiated events: keyboard, click, focus, paste.
   */
  // キー入力、クリック、フォーカス、貼り付けなど、ユーザー操作のイベントを個別の同期優先度で配信する。
  dispatchDiscrete(target: EventTarget, event: TerminalEvent): boolean {
    if (!this.discreteUpdates) {
      return this.dispatch(target, event);
    }
    return this.discreteUpdates(
      (t, e) => this.dispatch(t, e),
      target,
      event,
      undefined,
      undefined,
    );
  }

  /**
   * Dispatch with continuous priority.
   * For high-frequency events: resize, scroll, mouse move.
   */
  // リサイズ、スクロール、マウス移動など、高頻度のイベントを連続イベントの優先度で配信する。
  dispatchContinuous(target: EventTarget, event: TerminalEvent): boolean {
    const previousPriority = this.currentUpdatePriority;
    try {
      this.currentUpdatePriority = ContinuousEventPriority as number;
      return this.dispatch(target, event);
    } finally {
      this.currentUpdatePriority = previousPriority;
    }
  }
}
