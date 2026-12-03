/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useState } from 'react';
import {
  isTerminalStatus,
  readSubagentTranscript,
  type AgentUnifiedTask,
  type Message,
} from '@qwen-code/core';
import { useConfig } from '../contexts/ConfigContext.js';

// 【補足】このファイルの役割: サブエージェント（親エージェントから委譲されて動く子エージェント）の会話記録を
// 画面表示用に用意するフック。2 つの情報源をマージする:
//   (a) ディスク上の記録（readSubagentTranscript() で JSONL の記録ファイルから読む。過去分）
//   (b) メモリ上の liveMessages（実行中に追記される最新分）
// - 呼び出し元: components/AgentTranscriptView.tsx（詳細表示）、components/messages/SubagentGroupDisplay.tsx。
// - 戻り値の messages は、メイン会話と同じ表示パイプライン（Message → HistoryItem → 描画）で使える。
export interface AgentTranscriptState {
  messages: Message[];
  loading: boolean;
  error?: string;
}

export type AgentTranscriptSource = Pick<
  AgentUnifiedTask,
  'id' | 'agentId' | 'status' | 'liveMessages' | 'transcriptVersion'
>;

// 【補足】sourceKey は「どの記録ファイルのどのエージェントの読み込み結果か」を表すキー。表示対象が別エージェントに
// 切り替わったとき、前のエージェントの読み込み結果を誤って表示しないために使う。
interface AgentTranscriptDiskState extends AgentTranscriptState {
  sourceKey?: string;
}

/**
 * Loads the raw subagent transcript messages so the viewer can reuse the same
 * Message -> HistoryItem -> HistoryItemDisplay pipeline as the main session.
 */
// サブエージェントの未加工の記録メッセージを読み込み、ビューアーでもメインセッションと同じ Message → HistoryItem → HistoryItemDisplay の処理を使えるようにする。
export function useAgentTranscript(
  task: AgentTranscriptSource | undefined,
): AgentTranscriptState {
  const config = useConfig();
  const sessionId = config.getSessionId();
  const sessionTranscriptPath = config.getActiveSessionTranscriptPath();
  const liveMessages = task?.liveMessages;
  const transcriptVersion = task?.transcriptVersion;
  const isTerminal = task ? isTerminalStatus(task.status) : false;
  const sourceKey = task?.agentId
    ? `${sessionTranscriptPath}:${task.id}:${task.agentId}`
    : undefined;
  const [diskState, setDiskState] = useState<AgentTranscriptDiskState>({
    messages: [],
    loading: false,
  });

  // 【補足】ディスクからの読み込み。依存値（対象エージェントや、終了状態になったかどうか isTerminal）が変わるたびに再実行する。
  // isTerminal を依存に入れているのは、エージェント終了時に確定した記録を読み直すため。
  // cancelled フラグは、読み込み完了前に対象が変わったりアンマウントされたりしたとき、古い結果で state を上書きしないための定番の手法
  // （useEffect のクリーンアップ関数で true にする）。
  useEffect(() => {
    if (!task?.agentId) {
      setDiskState({ messages: [], loading: false, sourceKey });
      return;
    }

    let cancelled = false;
    setDiskState((previous) =>
      previous.sourceKey === sourceKey
        ? { ...previous, loading: true, error: undefined }
        : { messages: [], loading: true, sourceKey },
    );
    void readSubagentTranscript(
      { sessionTranscriptPath },
      sessionId,
      task.agentId,
    )
      .then((transcript) => {
        if (cancelled) return;
        setDiskState({
          messages: transcript?.messages ?? [],
          loading: false,
          sourceKey,
        });
      })
      .catch((error) => {
        if (cancelled) return;
        setDiskState({
          messages: [],
          loading: false,
          error: error instanceof Error ? error.message : String(error),
          sourceKey,
        });
      });

    return () => {
      cancelled = true;
    };
  }, [
    sessionId,
    sessionTranscriptPath,
    isTerminal,
    sourceKey,
    task?.agentId,
  ]);

  return useMemo<AgentTranscriptState>(() => {
    // `liveMessages` is appended in place while a detail view is active.
    // The version makes that mutation observable without copying the suffix.
    // 詳細画面が開いている間は liveMessages を直接更新して末尾に追記する。
    // バージョンを使えば、追加部分をコピーせずに変更を検知できる。
    void transcriptVersion;
    if (task?.agentId) {
      const live = liveMessages ?? [];
      if (diskState.sourceKey !== sourceKey) {
        return { messages: live, loading: true };
      }

      // 【補足】マージ処理: ディスクとメモリの両方にあるメッセージは uuid で重複を除き、ディスクにしかない古い分を前に、
      // メモリ上の最新分を後ろにつなげる。
      const liveUuids = new Set(live.map((message) => message.uuid));
      const diskOnly = diskState.messages.filter(
        (message) => !liveUuids.has(message.uuid),
      );
      return {
        messages: [...diskOnly, ...live],
        loading: diskState.loading,
        error: diskState.error,
      };
    }

    return {
      messages: [],
      loading: diskState.loading || !isTerminal,
    };
  }, [
    diskState,
    liveMessages,
    isTerminal,
    sourceKey,
    task?.agentId,
    transcriptVersion,
  ]);
}
