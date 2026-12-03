/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';

// 【補足】このファイルの役割: TUI（Ink/React で描いた端末 UI）内の、コンポーネントをまたぐ
// アプリ全体のイベントバス appEvents を定義する。React の props で渡しにくい通知
// （一時メッセージの表示、デバッグコンソールを開く、末尾へスクロール等）をここで発行・購読する。
// 主な利用箇所: ui/components/InputPrompt.tsx、Composer.tsx、DebugProfiler.tsx、
// ui/hooks/useLocalTuiSessionOrchestrator.ts。

// 【補足】入力欄付近に短時間だけ表示する「一時メッセージ」の種類。

export enum TransientMessageType {
  Warning = 'warning',
  Hint = 'hint',
  Success = 'success',
}

export interface TransientMessagePayload {
  /** Optional key used to replace or clear one specific message. */
  // 指定した１件のメッセージを置き換えたり消去したりする任意のキー。
  id?: string;
  /** Empty text clears the matching message id. */
  // テキストが空なら、一致する ID のメッセージを消去する。
  message: string;
  type: TransientMessageType;
  /** When true the message stays visible until replaced by another message. */
  // true なら別のメッセージで置き換えるまで表示を続ける。
  persist?: boolean;
  /** Overrides the default display duration for this message. */
  // このメッセージの表示時間を既定値から変更する。
  durationMs?: number;
}

// 【補足】長めに表示したい一時メッセージ用の表示時間（10 秒）。`10_000` の `_` は数値の桁区切り（Java と同じ）。
export const LONG_TRANSIENT_MESSAGE_DURATION_MS = 10_000;

export enum AppEvent {
  OpenDebugConsole = 'open-debug-console',
  Flicker = 'flicker',
  TerminalBackground = 'terminal-background',
  TransientMessage = 'transient-message',
  ScrollToBottom = 'scroll-to-bottom',
  UserScrolled = 'user-scrolled',
}

export interface UserScrolledPayload {
  /**
   * Whether the scrollable area is still pinned to the bottom after the user
   * scroll. Omitted when the caller can only report that manual scrolling
   * happened, not the resulting position.
   */
  // ユーザーのスクロール後もスクロール領域が末尾に固定されているかどうか。
  // 手動操作の有無しか通知できず、その後の位置が
  // 分からない呼び出し元は省略する。
  isAtBottom?: boolean;
}

// 【補足】イベント名 → リスナーが受け取る引数リスト（タプル型）の対応表。EventEmitter<AppEvents> と
// 型引数に渡すことで、emit/on の引数がイベントごとに型チェックされる。never[] は「引数なし」を表す。
export interface AppEvents {
  [AppEvent.OpenDebugConsole]: never[];
  [AppEvent.Flicker]: never[];
  [AppEvent.TerminalBackground]: [string];
  [AppEvent.TransientMessage]: [TransientMessagePayload];
  [AppEvent.ScrollToBottom]: never[];
  [AppEvent.UserScrolled]: [UserScrolledPayload?];
}

// 【補足】プロセス内で共有されるシングルトンのイベントバス（モジュールは 1 度しか評価されないため）。
// 使い方: appEvents.emit(AppEvent.TransientMessage, {...}) / appEvents.on(AppEvent.Flicker, () => ...)。
export const appEvents = new EventEmitter<AppEvents>();
