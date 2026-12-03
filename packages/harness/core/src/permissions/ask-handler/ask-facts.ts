/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Per-tool-call side channel for presenter-owned ask settlement facts.
 *
 * The decision says an ask ran and how it landed, but not which of the host's
 * own racers — the prompt, a PermissionRequest hook, or a recheck — answered
 * it. The presenter records that here, keyed by tool call id; the execution
 * gate consumes it.
 *
 * Session-scoped: a process-shared map could attribute one session's facts to
 * another's same tool call id.
 *
 * 日本語
 * ツール呼び出しごとの「サイドチャネル」。presenter（確認 UI を出す側）が持つ ask 決着の事実を記録する。
 *
 * 判定結果（decision）には「ask が実行され、どう決着したか」は含まれるが、ホスト側で競争していた
 * 複数の回答者 — 確認プロンプト、PermissionRequest フック、再チェック — のうち、どれが答えたかは含まれない。
 * presenter がそれをここにツール呼び出し ID をキーとして記録し、実行ゲートがそれを消費する。
 *
 * セッション単位で持つ: プロセス全体で共有する Map にすると、あるセッションの事実を
 * 別セッションの同じツール呼び出し ID に誤って結び付けかねないため。
 *
 * 【補足】このファイルの役割: permission-ask-channel.ts がセッションごとに createAskFactsStore() で
 * ストアを 1 つ作る。「誰が承認したか（winnerParty）」をテレメトリやログに残すための補助情報置き場。
 */

/** Presenter-side ask facts the decision cannot carry. （判定結果では運べない、presenter 側の ask に関する事実） */
export interface AskFacts {
  /** Which of the host's racers answered the prompt. （ホスト側で競争した回答者のうち、どれが確認に答えたか） */
  winnerParty?: string;
}

/** One session's ask facts, keyed by tool call id. （1 セッション分の ask 事実。ツール呼び出し ID がキー） */
export interface AskFactsStore {
  /** Record, or merge into what is already recorded for that tool call. （記録する。既に記録があればマージする） */
  record(toolCallId: string, stats: AskFacts): void;
  /** Read without clearing — for observers that run before the consumer. （消さずに読む。消費者より先に動く監視側向け） */
  peek(toolCallId: string): AskFacts | undefined;
  // 【補足】読み取ると同時に削除する（1 回だけ取り出す）。実行ゲートが使う。
  consume(toolCallId: string): AskFacts | undefined;
  /** Drop everything recorded. （記録をすべて破棄する） */
  clear(): void;
}

// 【補足】保持する最大件数。超えたら最も古いエントリから捨てる（簡易 LRU ではなく挿入順 FIFO）。
const MAX_TRACKED = 2000;

export function createAskFactsStore(): AskFactsStore {
  const byToolCall = new Map<string, AskFacts>();
  return {
    record(toolCallId: string, stats: AskFacts): void {
      if (!toolCallId) return;
      const existing = byToolCall.get(toolCallId);
      byToolCall.set(toolCallId, existing ? { ...existing, ...stats } : stats);
      // Bound the map: a long session must not grow it without limit.
      // Map の大きさに上限を設ける: 長いセッションで無制限に増え続けてはならない。
      // 【補足】JavaScript の Map は挿入順を保持するので、keys() の先頭が最も古いキーになる。
      if (byToolCall.size > MAX_TRACKED) {
        const oldest = byToolCall.keys().next().value;
        if (oldest !== undefined && oldest !== toolCallId) {
          byToolCall.delete(oldest);
        }
      }
    },
    peek(toolCallId: string): AskFacts | undefined {
      return byToolCall.get(toolCallId);
    },
    consume(toolCallId: string): AskFacts | undefined {
      const facts = byToolCall.get(toolCallId);
      byToolCall.delete(toolCallId);
      return facts;
    },
    clear(): void {
      byToolCall.clear();
    },
  };
}
