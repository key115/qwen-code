/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデル（アシスタント）が逐次ストリーミングしてくる、まだ確定していない
// 応答テキストを保持する小さな外部ストア（external store）を作る。
// React の useSyncExternalStore(subscribe, getSnapshot) で購読できる形
// （getSnapshot と subscribe の組）になっている。
// 主な呼び出し元: ui/session/cliSessionBridge.ts（テキストの差分受信時に append、
// 表示をクリアするときに replace('') を呼ぶ）。
// テキストを React の state に直接入れず別ストアにするのは、【推測】細かい差分ごとに
// アプリ全体を再描画させず、購読しているコンポーネントだけを更新するため。

// 【補足】ストアの公開インターフェース。
// - getSnapshot: 現在のテキストを返す。
// - subscribe: 変更通知のリスナーを登録し、登録解除用の関数を返す。
// - append: 末尾にテキストを追加する（ストリーミングの差分）。
// - replace: テキスト全体を置き換える（空文字でクリア）。
export interface PendingAssistantTextStore {
  getSnapshot: () => string;
  subscribe: (listener: () => void) => () => void;
  append: (text: string) => void;
  replace: (text: string) => void;
}

export function createPendingAssistantTextStore(
  initialText = '',
): PendingAssistantTextStore {
  let currentText = initialText;
  const listeners = new Set<() => void>();

  // 【補足】状態はクロージャ（closure）内の変数 currentText に閉じ込められ、外から直接は触れない。
  // Java でいう private フィールドを持つ匿名クラスのような使い方。
  // 値が変わらないときはリスナーを呼ばない（無駄な再描画を防ぐ）。append も replace 経由で通知する。
  const replace = (text: string) => {
    if (text === currentText) return;
    currentText = text;
    for (const listener of listeners) listener();
  };

  return {
    getSnapshot: () => currentText,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    append: (text) => replace(currentText + text),
    replace,
  };
}
