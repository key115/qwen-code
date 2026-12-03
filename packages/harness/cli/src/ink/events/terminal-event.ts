/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: DOM 風の伝播（キャプチャー/バブリング）に対応した端末イベントの基底
// クラス TerminalEvent と、配信対象ノードの最小インターフェース EventTarget を定義する。
// events/dispatcher.ts の Dispatcher が _set* 系メソッドで状態を書き換えながらハンドラーを呼ぶ。
// 派生クラス: keyboard-event.ts の KeyboardEvent、focus-event.ts の FocusEvent など。
// reconciler.ts の resolveEventType / resolveEventTimeStamp は配信中イベントの type / timeStamp を読む。

import { Event } from './event.js';

type EventPhase = 'none' | 'capturing' | 'at_target' | 'bubbling';

type TerminalEventInit = {
  bubbles?: boolean;
  cancelable?: boolean;
};

/**
 * Base class for all terminal events with DOM-style propagation.
 *
 * Extends Event so existing event types (ClickEvent, InputEvent,
 * TerminalFocusEvent) share a common ancestor and can migrate later.
 *
 * Mirrors the browser's Event API: target, currentTarget, eventPhase,
 * stopPropagation(), preventDefault(), timeStamp.
 */
// DOM 方式で伝播する全端末イベントの基底クラス。
// 既存の ClickEvent、InputEvent、TerminalFocusEvent が共通の祖先を持ち、後で移行できるよう Event を拡張する。
// target、currentTarget、eventPhase、stopPropagation()、preventDefault()、timeStamp はブラウザーの Event API に倣う。
export class TerminalEvent extends Event {
  readonly type: string;
  readonly timeStamp: number;
  readonly bubbles: boolean;
  readonly cancelable: boolean;

  private _target: EventTarget | null = null;
  private _currentTarget: EventTarget | null = null;
  private _eventPhase: EventPhase = 'none';
  private _propagationStopped = false;
  private _defaultPrevented = false;

  // 【補足】init 省略時は bubbles・cancelable とも true（ブラウザーの Event 既定値 false とは異なる点に注意）。
  // timeStamp は performance.now()（プロセス起動からの高精度ミリ秒）。
  constructor(type: string, init?: TerminalEventInit) {
    super();
    this.type = type;
    this.timeStamp = performance.now();
    this.bubbles = init?.bubbles ?? true;
    this.cancelable = init?.cancelable ?? true;
  }

  // 【補足】`get` はゲッター（アクセサープロパティ）。`event.target` のようにフィールド風に読めるが、
  // 書き込みはできない。Java の getTarget() をプロパティ構文で呼べるようにしたもの。
  get target(): EventTarget | null {
    return this._target;
  }

  get currentTarget(): EventTarget | null {
    return this._currentTarget;
  }

  get eventPhase(): EventPhase {
    return this._eventPhase;
  }

  get defaultPrevented(): boolean {
    return this._defaultPrevented;
  }

  stopPropagation(): void {
    this._propagationStopped = true;
  }

  // 【補足】即時停止は通常の伝播停止も兼ねる。`override` は基底クラスのメソッドを上書きすることを明示する
  // キーワード（Java の @Override に相当し、基底に無ければコンパイルエラー）。
  override stopImmediatePropagation(): void {
    super.stopImmediatePropagation();
    this._propagationStopped = true;
  }

  // 【補足】cancelable なイベントでだけ既定動作のキャンセルを記録する。Dispatcher.dispatch() の戻り値に反映される。
  preventDefault(): void {
    if (this.cancelable) {
      this._defaultPrevented = true;
    }
  }

  // -- Internal setters used by the Dispatcher
  // Dispatcher が使う内部用の設定メソッド。

  /** @internal （内部用。Dispatcher からだけ呼ぶ） */
  _setTarget(target: EventTarget): void {
    this._target = target;
  }

  /** @internal （内部用。Dispatcher からだけ呼ぶ） */
  _setCurrentTarget(target: EventTarget | null): void {
    this._currentTarget = target;
  }

  /** @internal （内部用。Dispatcher からだけ呼ぶ） */
  _setEventPhase(phase: EventPhase): void {
    this._eventPhase = phase;
  }

  /** @internal （内部用。Dispatcher からだけ呼ぶ） */
  _isPropagationStopped(): boolean {
    return this._propagationStopped;
  }

  /** @internal （内部用。Dispatcher からだけ呼ぶ） */
  _isImmediatePropagationStopped(): boolean {
    return this.didStopImmediatePropagation();
  }

  /**
   * Hook for subclasses to do per-node setup before each handler fires.
   * Default is a no-op.
   */
  // 各ハンドラーの発火前に、派生クラスがノードごとの準備を行えるフック。
  // 既定では何もしない。
  _prepareForTarget(_target: EventTarget): void {}
}

// 【補足】配信対象として必要な最小の形（構造的型付け: この 2 プロパティを持てば何でも EventTarget として扱える）。
// 実際には dom.ts の DOMElement がこれを満たす。Java の interface と違い implements 宣言は不要。
export type EventTarget = {
  parentNode: EventTarget | undefined;
  _eventHandlers?: Record<string, unknown>;
};
