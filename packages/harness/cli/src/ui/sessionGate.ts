/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ComponentType } from 'react';

/**
 * Where a session gate stands:
 * - `checking`: its first check (or a retry) is still running;
 * - `awaiting`: the user has to act before the session can continue;
 * - `ready`: the session may be used.
 */
// セッション開始条件の状態。
// checking は初回確認または再試行の途中、awaiting は続行にユーザー操作が必要、ready はセッションを利用できる状態。
export type SessionGateStatus = 'checking' | 'awaiting' | 'ready';

export interface SessionGateState {
  status: SessionGateStatus;
  /**
   * Whether the gate is showing its own UI. While it is, the gate takes over
   * the controls area and the CLI holds back its one-time startup actions.
   */
  // 開始条件を確認する独自の UI を表示しているか。
  // 表示中はその画面が操作領域を使い、CLI は起動時に一度だけ行う処理を保留する。
  visible: boolean;
}

export interface SessionGateProps {
  /** Reports every change of the gate's state to the CLI. */
  // セッション開始条件の状態が変わるたびに CLI に通知する。
  onStateChange(state: SessionGateState): void;
}

/**
 * A product-provided component mounted for the whole TUI session above every
 * other control. It renders nothing while it has nothing to show.
 */
// 製品が提供し、TUI セッション全体を通じて他の操作部品より上にマウントするコンポーネント。
// 表示すべき内容がない間は何も描かない。
export type SessionGate = ComponentType<SessionGateProps>;

/** The state a TUI without a session gate reports. */
// セッション開始条件を確認する仕組みを持たない TUI が報告する状態。
export const OPEN_SESSION_GATE: SessionGateState = {
  status: 'ready',
  visible: false,
};

/** The state a session gate starts from until it reports its own. */
// 開始条件の確認側から最初の報告が来るまでの初期状態。
export const INITIAL_SESSION_GATE: SessionGateState = {
  status: 'checking',
  visible: false,
};
