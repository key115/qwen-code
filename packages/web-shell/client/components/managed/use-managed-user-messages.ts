import { useCallback, useEffect, useRef, useState } from 'react';
import type { ManagedAgentProvider } from './managed-agent-provider';
import { managedRequestId } from './managed-session-storage';

// 【補足】このファイルの役割: マネージドセッションの「ユーザーメッセージキュー」（エージェントが
// 実行中の間に送ったメッセージを溜めておき、順に処理させる仕組み）を扱う React フック
// useManagedUserMessages を提供する。1 秒ごとにキューのスナップショットをポーリングし、
// submit（追加）/ edit（編集）/ withdraw（取り下げ）/ resume（再開）のコマンドを送る。
// 主な呼び出し元: ManagedSessionsPage.tsx。表示は ManagedUserMessageQueue.tsx。
// 型は OpenAPI から自動生成された generated/managed-agent-api.ts のスキーマを参照している。

// 【補足】`import('...')` 型は、ファイル先頭で import 文を書かずにその場で型だけ参照する TS の構文。
// snapshot は paused（キュー停止中か）と messages（キュー内メッセージ）を持つ。
export type ManagedUserMessageSnapshot =
  import('./generated/managed-agent-api').components['schemas']['UserMessageSnapshot'];
export type ManagedUserMessageCommand =
  import('./generated/managed-agent-api').components['schemas']['UserMessageCommand'];

export function useManagedUserMessages(
  provider: ManagedAgentProvider,
  sessionId?: string,
) {
  const [state, setState] = useState<{
    sessionId?: string;
    provider?: ManagedAgentProvider;
    snapshot?: ManagedUserMessageSnapshot;
    error?: string;
  }>({});
  const current = useRef({ sessionId, provider });
  current.current = { sessionId, provider };
  // 【補足】照会の連番。複数の照会が並行したとき、最後に発行したものの結果だけを採用する
  // （古い応答が後から届いて新しい状態を上書きするのを防ぐ）。
  const querySequence = useRef(0);
  // 【補足】キューを読み直す。セッション/プロバイダーが切り替わっていたら結果を捨てる。
  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      if (!sessionId || !provider.userMessages) return;
      const sequence = ++querySequence.current;
      try {
        const snapshot = await provider.userMessages.query(sessionId, {
          signal,
          clientId: 'managed-user-messages',
        });
        if (
          !signal?.aborted &&
          current.current.sessionId === sessionId &&
          current.current.provider === provider &&
          sequence === querySequence.current
        )
          setState({ sessionId, provider, snapshot });
      } catch {
        // A transient read failure must not discard an authoritative snapshot.
        // （訳: 一時的な読み取り失敗で、正式なスナップショットを捨ててはならない。）
      }
    },
    [provider, sessionId],
  );
  // 【補足】1 秒ごとのポーリング。前回の照会が終わっていなければ今回は飛ばす（running フラグ）。
  useEffect(() => {
    const controller = new AbortController();
    let running = false;
    const poll = async () => {
      if (running) return;
      running = true;
      try {
        await refresh(controller.signal);
      } finally {
        running = false;
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 1000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [refresh]);
  // 【補足】キューへのコマンドを送る。key は冪等キー（再送時に同じキーを渡せば二重適用されない。
  // 省略時は新規発行）。成功・失敗どちらでもキューを読み直し、失敗時はエラーを記録して再 throw する
  // （呼び出し元が入力欄の復元などを判断できるように）。
  const command = useCallback(
    async (command: ManagedUserMessageCommand, key = managedRequestId()) => {
      if (!sessionId || !provider.userMessages)
        throw new Error('User message queue unavailable');
      try {
        await provider.userMessages.command(sessionId, command, {
          idempotencyKey: key,
        });
        await refresh();
      } catch (error) {
        if (
          current.current.sessionId === sessionId &&
          current.current.provider === provider
        )
          setState((state) => ({
            ...state,
            error: error instanceof Error ? error.message : String(error),
          }));
        await refresh();
        throw error;
      }
    },
    [provider, sessionId, refresh],
  );
  const snapshot =
    state.sessionId === sessionId && state.provider === provider
      ? state.snapshot
      : undefined;
  // 【補足】supported は「スナップショットを一度でも取得できた」こと（＝サーバーがキュー機能を持つ）で判定する。
  return {
    snapshot,
    supported: !!snapshot,
    error:
      state.sessionId === sessionId && state.provider === provider
        ? state.error
        : undefined,
    command,
    refresh,
  };
}
