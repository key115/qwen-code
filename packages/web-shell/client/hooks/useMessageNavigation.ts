// 【補足】このファイルの役割: セッション ID と永続化レコード ID を指定して、
// メッセージ一覧の該当メッセージまでスクロール（定位）する関数を返すフック。
// 外部（ホストアプリや検索結果）からの「このメッセージへ移動」要求に使う。
// - 呼び出し元: client/App.tsx（navigateToMessage）
// - 履歴の解決: client/daemon/session/DaemonSessionProvider の履歴ナビゲーションストア
//   （resolveMessageRecord）、実際のスクロール: client/components/MessageList の scrollToSearchHit
import { useCallback, useEffect, useRef, type RefObject } from 'react';
import { useDaemonHistoryNavigationStore } from '../daemon/session/DaemonSessionProvider';
import type { MessageListHandle } from '../components/MessageList';

export interface WebShellMessageNavigationRequest {
  sessionId: string;
  /** JSONL 持久化记录 ID，不是渲染块 ID、摘要或时间戳。 （JSONL に永続化されたレコード ID。描画ブロック ID・要約・タイムスタンプではない） */
  recordId: string;
  signal?: AbortSignal;
}

// 【補足】移動結果。located=成功、not_found=該当なし、not_ready=接続/表示の準備未完了、
// session_mismatch=別セッションを表示中、unsupported=旧形式（legacy）履歴で非対応、
// cancelled=新しい要求や中断で取り消し、error=スクロール失敗など。
export type WebShellMessageNavigationResult = {
  status:
    | 'located'
    | 'not_found'
    | 'not_ready'
    | 'session_mismatch'
    | 'unsupported'
    | 'cancelled'
    | 'error';
};

export function useMessageNavigation(
  messageListRef: RefObject<MessageListHandle | null>,
  active = true,
) {
  const history = useDaemonHistoryNavigationStore();
  // 【補足】generation（世代番号）を進めると進行中の要求は isCurrent() が false になり取り消される。
  // 非アクティブ化・アンマウント・新しい要求の開始で進める。
  const generation = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;
  useEffect(() => {
    if (!active) generation.current += 1;
  }, [active]);
  const currentHistory = useRef(history);
  currentHistory.current = history;
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      generation.current += 1;
    };
  }, [history]);

  return useCallback(
    async ({
      sessionId,
      recordId,
      signal,
    }: WebShellMessageNavigationRequest): Promise<WebShellMessageNavigationResult> => {
      if (
        !mounted.current ||
        currentHistory.current !== history ||
        signal?.aborted
      )
        return { status: 'cancelled' };
      const state = history.getSnapshot();
      const viewport = history.getViewportSnapshot();
      if (!state.sessionId) return { status: 'not_ready' };
      if (state.sessionId !== sessionId) return { status: 'session_mismatch' };
      if (state.mode === 'legacy') return { status: 'unsupported' };
      if (
        !activeRef.current ||
        !viewport.connected ||
        state.mode !== 'ready' ||
        !messageListRef.current?.scrollToSearchHit
      )
        return { status: 'not_ready' };
      if (!recordId.trim()) return { status: 'not_found' };
      // 只有可执行的新定位才取代旧请求；被拒绝的调用不改变当前任务。
      // 実行可能な新しい定位要求だけが古い要求を置き換える。拒否された呼び出しは現在のタスクを変えない。
      // 【補足】手順: 1) レコード ID を履歴から解決（await）2) 取り消されていないか確認
      // 3) 一覧をスクロール（await）4) 再度確認して結果を返す。await の後は毎回 isCurrent() で
      // 状況が変わっていないか（別要求・中断・セッション切替・表示更新）を確かめる。
      const token = ++generation.current;
      const isCurrent = () =>
        mounted.current &&
        activeRef.current &&
        currentHistory.current === history &&
        generation.current === token &&
        !signal?.aborted &&
        history.getSnapshot().sessionId === sessionId &&
        history.getViewportSnapshot().revision === viewport.revision;
      try {
        const hit = await history.resolveMessageRecord(recordId, { isCurrent });
        if (!isCurrent()) return { status: 'cancelled' };
        if (!history.getViewportSnapshot().connected)
          return { status: 'not_ready' };
        if (!hit) return { status: 'not_found' };
        const located = await messageListRef.current?.scrollToSearchHit?.(
          hit,
          isCurrent,
        );
        if (!isCurrent() || located === 'cancelled')
          return { status: 'cancelled' };
        if (!history.getViewportSnapshot().connected)
          return { status: 'not_ready' };
        return { status: located ? 'located' : 'error' };
      } catch {
        if (!isCurrent()) return { status: 'cancelled' };
        return {
          status: history.getViewportSnapshot().connected
            ? 'error'
            : 'not_ready',
        };
      }
    },
    [history, messageListRef],
  );
}
