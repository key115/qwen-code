// 【補足】このファイルの役割: 応答ストリーミング中に表示する「推定出力トークン数」と「内容を受信中か」を、
// transcript ブロック（会話の表示単位）から計算するフック。client/components/StreamingStatus.tsx から呼ばれる。
// CLI 版（packages/cli/src/ui/components/LoadingIndicator.tsx など）と同じ見え方になるよう計算式を合わせている。
// 実際のトークン数ではなく「文字数 / 4」による概算で、表示値は 100ms ごとに実値へ滑らかに近づける（アニメーション）。
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  useStreamingState,
  useTranscriptBlocks,
} from '@qwen-code/web-shell/daemon-react-sdk';

// 【補足】フックの戻り値。estimatedOutputTokens=推定出力トークン数、isReceivingContent=本文を受信中か。
interface LoadingMetrics {
  estimatedOutputTokens: number;
  isReceivingContent: boolean;
}

// 【補足】ブロック走査の結果。chars=メインエージェントの本文とツール引数の合計文字数、
// agentTokens=サブエージェントが報告したトークン数の合計、isReceiving=ストリーミング中の本文ブロックがあるか。
interface BlocksScan {
  chars: number;
  agentTokens: number;
  isReceiving: boolean;
}

/**
 * CLI-aligned streaming loading metrics derived from transcript blocks.
 *
 * CLI source (use-llm-stream.ts + LoadingIndicator.tsx):
 * - streamingChars: accumulated from text_delta (+text.length) and
 *   ToolCallRequest (+JSON.stringify(args).length). Reset only on new
 *   user queries, NOT on tool-result continuations.
 * - isReceivingContent: false at submitQuery start, true on first
 *   content event. Never changed elsewhere (tool calls don't flip it).
 * - outputTokens = agentTokens + round(animatedChars / 4)
 *   where agentTokens = sum of subagent task_execution.tokenCount
 * - Animation: 100ms interval, gap<70→+3, 70-200→+20%, >200→+50
 *
 * 日本語
 * transcript ブロックから導出する、CLI と揃えたストリーミング中のローディング指標。
 *
 * CLI 側の実装（use-llm-stream.ts + LoadingIndicator.tsx）:
 * - streamingChars: text_delta（+text.length）と ToolCallRequest（+JSON.stringify(args).length）から
 *   累積する。リセットは新しいユーザー入力のときだけで、ツール結果を受けた続きの応答ではリセットしない。
 * - isReceivingContent: submitQuery 開始時に false、最初の内容イベントで true。
 *   それ以外では変わらない（ツール呼び出しで切り替わることはない）。
 * - outputTokens = agentTokens + round(animatedChars / 4)
 *   ここで agentTokens = サブエージェントの task_execution.tokenCount の合計
 * - アニメーション: 100ms 間隔。差が 70 未満 → +3、70〜200 → +20%、200 超 → +50
 *
 * 【補足】【注意: 実装との差異】この Web Shell 実装の isReceiving は「最後のユーザー入力以降に
 * streaming 中のメインエージェント本文ブロックがあるか」で毎回計算し直すため、本文ブロックの
 * ストリーミングが終わると false に戻りうる（CLI の「一度 true になったら変わらない」とは異なる）。
 */
export function useStreamingLoadingMetrics(): LoadingMetrics {
  const streamingState = useStreamingState();
  const blocks = useTranscriptBlocks();
  const isActive = streamingState !== 'idle';

  // 【補足】displayRef=アニメーション中の表示上の文字数、prevCharsRef=前回レンダー時の実文字数。
  // どちらも再描画を起こさずに値を保持するため ref を使う。
  const displayRef = useRef(0);
  const prevCharsRef = useRef(0);

  const [metrics, setMetrics] = useState<LoadingMetrics>({
    estimatedOutputTokens: 0,
    isReceivingContent: false,
  });

  // Derive metrics from transcript blocks via useMemo (avoids O(n) work in render body).
  // transcript ブロックから useMemo で指標を導出する（レンダー本体で毎回 O(n) の処理をしないため）。
  // 【補足】手順: 1) 末尾から最後のユーザーブロックを探す 2) それ以降（今回の応答分）だけを走査する。
  // parentToolCallId を持つブロックはサブエージェント内部のものなので文字数には数えない。
  const scan = useMemo((): BlocksScan => {
    let chars = 0;
    let agentTokens = 0;
    let isReceiving = false;
    const countedToolIds = new Set<string>();

    let lastUserIndex = -1;
    for (let i = blocks.length - 1; i >= 0; i--) {
      if (blocks[i]!.kind === 'user') {
        lastUserIndex = i;
        break;
      }
    }

    for (let i = lastUserIndex + 1; i < blocks.length; i++) {
      const block = blocks[i]!;

      // Main agent assistant text (not subagent).
      // メインエージェントのアシスタント本文（サブエージェントのものは除く）。
      if (block.kind === 'assistant' && !block.parentToolCallId) {
        chars += block.text.length;
        if (block.streaming) {
          isReceiving = true;
        }
      }

      // Tool args (like CLI's ToolCallRequest → JSON.stringify(args).length).
      // Also extract subagent tokenCount (like CLI's Composer agentTokens).
      // ツール引数（CLI の ToolCallRequest → JSON.stringify(args).length と同様）。
      // あわせてサブエージェントの tokenCount も取り出す（CLI の Composer の agentTokens と同様）。
      // 【補足】同じツール呼び出しを二重に数えないよう、集計済みの toolCallId を Set で記録する。
      if (block.kind === 'tool' && !block.parentToolCallId) {
        if (block.rawInput !== undefined) {
          try {
            chars += JSON.stringify(block.rawInput).length;
          } catch {
            // Best-effort
            // ベストエフォート（循環参照などで文字列化できなければ数えない）
          }
        }
        const taskTokens = getTaskExecutionTokenCount(block.rawOutput);
        if (taskTokens !== undefined && !countedToolIds.has(block.toolCallId)) {
          agentTokens += taskTokens;
          countedToolIds.add(block.toolCallId);
        }
      }
    }

    return { chars, agentTokens, isReceiving };
  }, [blocks]);

  // Sync refs from memoized scan results.
  // メモ化した走査結果を ref に同期する。
  // 【補足】setInterval のコールバックは作成時の変数を閉じ込める（クロージャ）ため、
  // 最新の走査結果は ref 経由で読む。こうすると effect を毎回作り直さずに済む。
  const scanRef = useRef(scan);
  scanRef.current = scan;

  // Snap down immediately on reset (no animation needed for decrease).
  // リセット時はすぐに下げる（減少方向にはアニメーション不要）。
  if (scan.chars < prevCharsRef.current) {
    displayRef.current = scan.chars;
  }
  prevCharsRef.current = scan.chars;

  // Animation loop: 100ms interval, smooth interpolation.
  // アニメーションループ: 100ms 間隔で滑らかに補間する。
  // 【補足】ストリーミングしていない（idle）間はタイマーを止めて 0 にリセットする。
  // 依存は isActive だけなので、タイマーは応答の開始/終了時にだけ作り直される。
  useEffect(() => {
    if (!isActive) {
      displayRef.current = 0;
      setMetrics({ estimatedOutputTokens: 0, isReceivingContent: false });
      return;
    }

    const id = setInterval(() => {
      const { chars: realValue, agentTokens, isReceiving } = scanRef.current;

      // Snap down on reset.
      // リセット時は即座に下げる。
      if (realValue < displayRef.current) {
        displayRef.current = realValue;
        setMetrics({
          estimatedOutputTokens: agentTokens + Math.round(realValue / 4),
          isReceivingContent: isReceiving,
        });
        return;
      }

      const gap = realValue - displayRef.current;
      if (gap <= 0) {
        // No char movement, but sync agentTokens and isReceivingContent.
        // 文字数の変化は無いが、agentTokens と isReceivingContent は同期する。
        // 【補足】値が同じなら prev をそのまま返し、不要な再描画を避ける（関数形式の setState）。
        setMetrics((prev) => {
          const next = {
            estimatedOutputTokens:
              agentTokens + Math.round(displayRef.current / 4),
            isReceivingContent: isReceiving,
          };
          if (
            prev.estimatedOutputTokens === next.estimatedOutputTokens &&
            prev.isReceivingContent === next.isReceivingContent
          ) {
            return prev;
          }
          return next;
        });
        return;
      }

      // Smooth interpolation: small gaps crawl, large gaps leap.
      // 滑らかな補間: 差が小さいときはゆっくり、大きいときは大きく進める。
      let increment: number;
      if (gap < 70) {
        increment = 3;
      } else if (gap <= 200) {
        increment = Math.max(3, Math.round(gap * 0.2));
      } else {
        increment = 50;
      }

      const next = Math.min(displayRef.current + increment, realValue);
      displayRef.current = next;

      setMetrics({
        estimatedOutputTokens: agentTokens + Math.round(next / 4),
        isReceivingContent: isReceiving,
      });
    }, 100);

    return () => clearInterval(id);
  }, [isActive]);

  return metrics;
}

// 【補足】ツールの出力（rawOutput）がサブエージェント実行結果（type: 'task_execution'）なら、
// そのトークン数を返す。tokenCount を優先し、無ければ executionSummary.outputTokens を使う。
// unknown 型は使う前に型チェック（typeof / in）で絞り込む必要がある（Java の Object を instanceof で確認するのに近い）。
function getTaskExecutionTokenCount(rawOutput: unknown): number | undefined {
  if (
    typeof rawOutput !== 'object' ||
    rawOutput === null ||
    !('type' in rawOutput) ||
    (rawOutput as { type: unknown }).type !== 'task_execution'
  ) {
    return undefined;
  }
  const obj = rawOutput as Record<string, unknown>;
  const tokenCount = obj['tokenCount'];
  if (typeof tokenCount === 'number' && tokenCount > 0) return tokenCount;
  const summary = obj['executionSummary'];
  if (typeof summary === 'object' && summary !== null) {
    const outputTokens = (summary as Record<string, unknown>)['outputTokens'];
    if (typeof outputTokens === 'number' && outputTokens > 0)
      return outputTokens;
  }
  return undefined;
}
