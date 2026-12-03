/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createContext,
  useCallback,
  useMemo,
  useState,
  type ReactNode,
} from 'react';

// 【補足】このファイルの役割: Web Shell 全体で共有する小さな React Context（コンテキスト）群をまとめた場所。
// React の Context は「親から深い子孫へ props を手渡しせずに値を配る仕組み」で、Java でいえば
// スレッドローカルや DI コンテナから値を引くイメージに近い（Provider の内側でだけ有効）。
//   - CompactModeContext: メッセージ一覧を詰めた表示にするか（MessageItem.tsx / MessageList.tsx が参照）
//   - ArrowKeyHistoryContext: 入力欄で ↑/↓ キーによる入力履歴呼び出しを有効にするか（localStorage に保存）
//   - TodoTimelineContext / TodoDetailContext: TODO 一覧の変化履歴・詳細（WebShellTranscript.tsx などで提供）
import type { TodoDetail, TodoSnapshotDiff } from './utils/todos';

// 【補足】既定値 false。Provider の外で使われた場合は通常（非コンパクト）表示になる。
export const CompactModeContext = createContext(false);

const ARROW_KEY_HISTORY_STORAGE_KEY = 'qwen-code-web-shell-arrow-key-history';

// 【補足】setEnabled が undefined のときは「ホストが無効化しているので設定 UI で切り替えさせない」の意味。
// 値が null のときは Provider の外（設定自体が提供されていない）。
export const ArrowKeyHistoryContext = createContext<{
  enabled: boolean;
  setEnabled?: (enabled: boolean) => void;
} | null>(null);

/**
 * 【補足】↑/↓キー履歴の設定を保持・永続化する Provider。
 * 1. 初期値は localStorage から読む（'false' が保存されていなければ有効）。
 *    プライベートブラウズ等で localStorage が例外を投げる環境では true にフォールバックする。
 * 2. 変更時は state を更新し、localStorage にも書き込む（失敗しても画面上の設定は反映される）。
 * 3. disabledByHost が true のとき（埋め込み先のホストアプリが無効化を指定）は、
 *    保存値に関係なく enabled=false とし、setEnabled も渡さない。
 * useMemo で value オブジェクトを使い回すのは、毎レンダーで新しいオブジェクトを作ると
 * Context を読む全コンポーネントが無駄に再レンダーされるため。
 */
export function ArrowKeyHistoryProvider({
  children,
  disabledByHost = false,
}: {
  children: ReactNode;
  disabledByHost?: boolean;
}) {
  const [enabled, setEnabled] = useState(() => {
    try {
      return (
        window.localStorage.getItem(ARROW_KEY_HISTORY_STORAGE_KEY) !== 'false'
      );
    } catch {
      return true;
    }
  });
  const updateEnabled = useCallback((next: boolean) => {
    setEnabled(next);
    try {
      window.localStorage.setItem(ARROW_KEY_HISTORY_STORAGE_KEY, String(next));
    } catch {
      // The active Web Shell still gets the new preference if storage is unavailable.
      // ストレージが使えなくても、表示中の Web Shell には新しい設定が反映される（state は更新済みのため）。
    }
  }, []);
  const preference = useMemo(
    () => ({
      enabled: enabled && !disabledByHost,
      setEnabled: disabledByHost ? undefined : updateEnabled,
    }),
    [disabledByHost, enabled, updateEnabled],
  );
  return (
    <ArrowKeyHistoryContext.Provider value={preference}>
      {children}
    </ArrowKeyHistoryContext.Provider>
  );
}

/**
 * Per-snapshot status diffs (keyed by tool callId or plan message id), so a
 * history row can render what changed in that snapshot without re-deriving it
 * from the whole transcript. Empty by default so a row rendered outside the
 * provider still falls back gracefully.
 *
 * 日本語
 * スナップショット（TODO 一覧の各時点の状態）ごとのステータス差分。キーはツールの callId または
 * プランメッセージの id。これにより履歴の各行が、トランスクリプト全体から再計算することなく
 * 「そのスナップショットで何が変わったか」を描画できる。既定値は空 Map なので、
 * Provider の外で描画された行でも問題なく（差分なしとして）動く。
 */
export const TodoTimelineContext = createContext<Map<string, TodoSnapshotDiff>>(
  new Map(),
);

/**
 * Per-todo timing and resource detail keyed by todoStateKey, consumed by the
 * expanded todo list so a finished task can reveal when it ran and what it
 * spent. Empty by default so a row rendered outside the provider (or in tests)
 * simply shows no expander.
 *
 * 日本語
 * todoStateKey をキーにした、TODO ごとの所要時間・リソース使用量の詳細。展開表示の TODO 一覧が参照し、
 * 完了したタスクについて「いつ実行され、何を消費したか」を表示できるようにする。既定値は空 Map なので、
 * Provider の外（やテスト）で描画された行では単に展開ボタンが出ないだけになる。
 */
export const TodoDetailContext = createContext<Map<string, TodoDetail>>(
  new Map(),
);

/**
 * Provides both todo contexts in one wrapper so the message list stays at a
 * single nesting level (one provider in the tree, not two).
 *
 * 日本語
 * 2 つの TODO 用 Context をまとめて提供するラッパー。メッセージ一覧側から見ると
 * ネストが 1 段で済む（ツリー上に Provider を 2 つ並べて書かずに済む）。
 */
export function TodoContextsProvider({
  timeline,
  details,
  children,
}: {
  timeline: Map<string, TodoSnapshotDiff>;
  details: Map<string, TodoDetail>;
  children: ReactNode;
}) {
  return (
    <TodoTimelineContext.Provider value={timeline}>
      <TodoDetailContext.Provider value={details}>
        {children}
      </TodoDetailContext.Provider>
    </TodoTimelineContext.Provider>
  );
}
