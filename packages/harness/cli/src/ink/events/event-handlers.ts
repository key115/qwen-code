/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: <Box> などに渡せるイベントハンドラー props の型と、
// それを引くための対応表を定義する。
// - EventHandlerProps: onKeyDown / onFocus などの props の型（components/Box.tsx の Props と対応）。
// - HANDLER_FOR_EVENT: イベント種別 → props 名。events/dispatcher.ts がノードからハンドラーを取り出すのに使う。
// - EVENT_HANDLER_PROPS: reconciler.ts が props を「イベントハンドラー」と「通常属性」に振り分けるのに使う。
// `import type` は型情報だけを読み込む構文で、コンパイル後の JavaScript には残らない。

import type { ClickEvent } from './click-event.js';
import type { FocusEvent } from './focus-event.js';
import type { KeyboardEvent } from './keyboard-event.js';
import type { PasteEvent } from './paste-event.js';
import type { ResizeEvent } from './resize-event.js';

type KeyboardEventHandler = (event: KeyboardEvent) => void;
type FocusEventHandler = (event: FocusEvent) => void;
type PasteEventHandler = (event: PasteEvent) => void;
type ResizeEventHandler = (event: ResizeEvent) => void;
type ClickEventHandler = (event: ClickEvent) => void;
type HoverEventHandler = () => void;

/**
 * Props for event handlers on Box and other host components.
 *
 * Follows the React/DOM naming convention:
 * - onEventName: handler for bubble phase
 * - onEventNameCapture: handler for capture phase
 */
// Box などホストコンポーネントのイベントハンドラー用プロパティ。
// React/DOM の命名規則に従い、onEventName はバブリング、onEventNameCapture はキャプチャー段階に使う。
export type EventHandlerProps = {
  onKeyDown?: KeyboardEventHandler;
  onKeyDownCapture?: KeyboardEventHandler;

  onFocus?: FocusEventHandler;
  onFocusCapture?: FocusEventHandler;
  onBlur?: FocusEventHandler;
  onBlurCapture?: FocusEventHandler;

  onPaste?: PasteEventHandler;
  onPasteCapture?: PasteEventHandler;

  onResize?: ResizeEventHandler;

  onClick?: ClickEventHandler;
  onMouseEnter?: HoverEventHandler;
  onMouseLeave?: HoverEventHandler;
};

/**
 * Reverse lookup: event type string → handler prop names.
 * Used by the dispatcher for O(1) handler lookup per node.
 */
// イベント種別の文字列からハンドラーのプロパティ名を逆引きする。
// ディスパッチャーがノードごとに定数時間でハンドラーを探せる。
export const HANDLER_FOR_EVENT: Record<
  string,
  { bubble?: keyof EventHandlerProps; capture?: keyof EventHandlerProps }
> = {
  keydown: { bubble: 'onKeyDown', capture: 'onKeyDownCapture' },
  focus: { bubble: 'onFocus', capture: 'onFocusCapture' },
  blur: { bubble: 'onBlur', capture: 'onBlurCapture' },
  paste: { bubble: 'onPaste', capture: 'onPasteCapture' },
  resize: { bubble: 'onResize' },
  click: { bubble: 'onClick' },
};
// 【補足】onMouseEnter / onMouseLeave は表に無い。これらはバブリングしない（Box.tsx の説明参照）ため、
// キャプチャー/バブリングを行う dispatcher 経由ではなく別経路で呼ぶ想定と思われる【推測】。

/**
 * Set of all event handler prop names, for the reconciler to detect
 * event props and store them in _eventHandlers instead of attributes.
 */
// リコンサイラーがイベント用プロパティを識別し、通常の属性と分けて _eventHandlers に保存するための、全プロパティ名の集合。
export const EVENT_HANDLER_PROPS = new Set<string>([
  'onKeyDown',
  'onKeyDownCapture',
  'onFocus',
  'onFocusCapture',
  'onBlur',
  'onBlurCapture',
  'onPaste',
  'onPasteCapture',
  'onResize',
  'onClick',
  'onMouseEnter',
  'onMouseLeave',
]);
