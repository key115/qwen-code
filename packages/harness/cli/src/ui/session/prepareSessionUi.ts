/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionHandle } from '../../session/session.js';
import {
  createCliSessionBridge,
  type CliSessionBridge,
} from './cliSessionBridge.js';
import type { HistoryItemWithoutId } from '../types.js';
import { getSessionDisplayState } from './sessionDisplayState.js';

// 【補足】このファイルの役割: 「セッション（SessionHandle。会話の実行状態を持つ本体）」と
// 「TUI 側の表示用ブリッジ（CliSessionBridge）」を結び付けた SessionUiBinding を作る。
// - kind 'external': 外部（別プロセスやリモートなど）で動くセッションに UI を付ける場合。
//   startup/rootCommandHandler.ts から prepareSessionUi() 経由で作られる。
// - kind 'local': この CLI プロセス内で動くセッション。ui/AppContainer.tsx が createSessionUiBinding(session, 'local') で作る。
// 両者の違いは、初期表示で承認待ちを出すか（sessionDisplayState.ts）と、dispose 時にセッションを解放するか。

// 【補足】会話履歴に 1 項目を追加する関数の型。実体は UI（React 側）が bindHistoryWriter() で後から渡す。
type HistoryWriter = (item: HistoryItemWithoutId) => void;
export interface SessionUiBinding {
  /** Local execution owns paste preparation and permission-mode events. */
  // 貼り付けの準備と権限モードのイベントはローカル実行側が担当する。
  readonly kind?: 'local' | 'external';
  readonly session: SessionHandle;
  readonly uiSession: CliSessionBridge;
  bindHistoryWriter(writer: HistoryWriter): () => void;
  dispose(): Promise<void>;
}
/** Bind the product's session to the existing UI. Local creation stays unchanged. */
// 製品のセッションを既存の UI に結び付ける。
// ローカルでの作成手順は従来どおり。
export function prepareSessionUi(
  session?: SessionHandle,
): SessionUiBinding | undefined {
  return session ? createSessionUiBinding(session) : undefined;
}
// 【補足】処理の流れ:
// 1. セッションの現在状態から初期表示用の状態を作る（getSessionDisplayState）。
// 2. CliSessionBridge を作る。ブリッジが履歴に項目を足したいときは addHistoryItem を呼ぶが、
//    書き込み先（historyWriter）は UI のマウント後に bindHistoryWriter() で設定されるまで存在しない。
//    設定前に呼ばれた場合は取りこぼしを黙って見逃さないよう例外を投げる。
// 3. bindHistoryWriter() の戻り値は解除関数。別の writer に差し替え済みなら解除しない（古い解除で新しい writer を消さないため）。
// 4. dispose() はブリッジを破棄し、外部セッションの場合だけ session.release() で解放する
//    （ローカルセッションの寿命は呼び出し元が管理する【推測】）。
export function createSessionUiBinding(
  session: SessionHandle,
  kind: 'local' | 'external' = 'external',
): SessionUiBinding {
  let historyWriter: HistoryWriter | undefined;
  const initialState = getSessionDisplayState(session.getState(), kind);
  const uiSession = createCliSessionBridge({
    port: session,
    initialState,
    formatRequestError: (operation, message) =>
      session.describeOperationError(operation, message),
    addHistoryItem: (item) => {
      if (!historyWriter)
        throw new Error('Session history consumer is not attached');
      historyWriter(item);
    },
  });
  return {
    kind,
    session,
    uiSession,
    bindHistoryWriter(writer) {
      historyWriter = writer;
      return () => {
        if (historyWriter === writer) historyWriter = undefined;
      };
    },
    async dispose() {
      uiSession.dispose();
      if (kind !== 'local') await session.release();
    },
  };
}
