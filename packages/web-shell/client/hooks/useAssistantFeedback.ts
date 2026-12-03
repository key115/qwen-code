// 【補足】このファイルの役割: アシスタントの各ターンに対するユーザー評価（満足／不満足のマーク）を
// 保持・更新し、永続化（utils/assistantFeedback の read/write、ブラウザの localStorage）するフック。
// 呼び出し元: components/MessageList.tsx（トランスクリプト単位で 1 回使う）。
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  readAssistantFeedbackStore,
  setAssistantFeedbackRating,
  writeAssistantFeedbackStore,
  type AssistantFeedbackRating,
  type AssistantFeedbackStore,
} from '../utils/assistantFeedback';

const NO_RATINGS: Record<string, AssistantFeedbackRating> = {};

export interface UseAssistantFeedbackResult {
  /** Marks for the current session, keyed by turn prompt id. （現在のセッションの評価。キーはターンのプロンプト ID） */
  ratings: Readonly<Record<string, AssistantFeedbackRating>>;
  /** Marks `promptId` with `rating`, or clears it when `rating` is null. （`promptId` に `rating` を付ける。`rating` が null なら解除する） */
  rate(promptId: string, rating: AssistantFeedbackRating | null): void;
  /** Current mark for a turn, for the host payload's `previousRating`. （ターンの現在の評価。ホストへ送るペイロードの `previousRating` に使う） */
  ratingForTurn(
    promptId: string | undefined,
  ): AssistantFeedbackRating | undefined;
}

/**
 * Owns the satisfied / not-satisfied marks for one transcript.
 *
 * State lives here rather than in a message row because the transcript
 * virtualizes: a row that scrolls out is unmounted and rebuilt.
 *
 * 日本語
 * 1 つのトランスクリプトに対する「満足／不満足」のマークを管理する。
 *
 * 状態をメッセージ行ではなくここに置くのは、トランスクリプトが仮想化（virtualize）されているため。
 * スクロールで画面外に出た行はアンマウントされ、戻ると作り直されるので、行の state は失われる。
 * 【補足】ストアは「セッション ID → ターン ID → 評価」の 2 段のマップ。初期値は保存領域から読み込み、
 * store が変わるたびに書き戻す。ratingForTurn は ref 経由で最新の store を読むので、
 * store が変わっても関数の参照が変わらず、子コンポーネントの不要な再描画を防げる。
 */
export function useAssistantFeedback(
  sessionId: string | undefined,
): UseAssistantFeedbackResult {
  const [store, setStore] = useState<AssistantFeedbackStore>(
    readAssistantFeedbackStore,
  );
  // Hydrating is not an edit, so the first render must not write back.
  // 読み込み（hydrate）は編集ではないので、最初の描画で書き戻してはならない。
  // 【補足】初期値の参照を覚えておき、下の useEffect で「初期値のままなら書き込まない」と判定する。
  const hydratedStore = useRef(store);
  const storeRef = useRef(store);
  storeRef.current = store;

  const rate = useCallback(
    (turnId: string, rating: AssistantFeedbackRating | null) => {
      if (!sessionId || !turnId) return;
      setStore((current) =>
        setAssistantFeedbackRating(current, sessionId, turnId, rating),
      );
    },
    [sessionId],
  );

  const ratingForTurn = useCallback(
    (turnId: string | undefined) =>
      sessionId && turnId ? storeRef.current[sessionId]?.[turnId] : undefined,
    [sessionId],
  );

  useEffect(() => {
    if (store === hydratedStore.current) return;
    writeAssistantFeedbackStore(store);
  }, [store]);

  return {
    ratings: (sessionId && store[sessionId]) || NO_RATINGS,
    rate,
    ratingForTurn,
  };
}
