/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデルの「思考（thinking）」テキストのストリーミング差分を溜め、
// 履歴に確定させるときに同じ内容を二重に記録しないよう管理する。
// 主な呼び出し元:
//  - ui/session/cliSessionBridge.ts: createThinkingTextState() でインスタンスを作り、表示クリア時に clearPending を呼ぶ。
//  - ui/utils/assistantStreamProjection.ts: thinking_delta ごとに append し、本文の text_delta が来たら
//    takePending で取り出して markPersisted が true のときだけ履歴に 'thinking' 項目を追加する。
//  - ui/utils/assistantMessageProjection.ts: 完成したメッセージ側からも markPersisted で重複を確認する。
//
// 各メソッド:
// - append: 未確定テキストに追記し、追記後の全体を返す（途中経過の要約表示に使う）。
// - takePending: 未確定テキストを取り出し、内部は空にする。
// - clearPending: 未確定テキストだけを捨てる。
// - reset: 未確定テキストと「記録済み」情報の両方を消す。
// - markPersisted: 前後の空白を除いたテキストを記録済みとして登録する。空文字や登録済みなら false。
export interface ThinkingTextState {
  append: (text: string) => string;
  takePending: () => string;
  clearPending: () => void;
  reset: () => void;
  markPersisted: (text: string) => boolean;
}

export function createThinkingTextState(): ThinkingTextState {
  let pendingText = '';
  // 【補足】履歴に記録済みの思考テキスト（trim 後）の集合。ストリーミング経由と完成メッセージ経由の
  // 両方から同じ思考が届いても、1 回しか履歴に出さないための重複排除キー。
  const persistedKeys = new Set<string>();

  return {
    append: (text) => {
      pendingText += text;
      return pendingText;
    },
    takePending: () => {
      const text = pendingText;
      pendingText = '';
      return text;
    },
    clearPending: () => {
      pendingText = '';
    },
    reset: () => {
      pendingText = '';
      persistedKeys.clear();
    },
    markPersisted: (text) => {
      const key = text.trim();
      if (!key || persistedKeys.has(key)) return false;
      persistedKeys.add(key);
      return true;
    },
  };
}
