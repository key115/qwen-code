import type {
  DaemonSessionWorkflowTaskStatus,
  DaemonWorkflowDispatchStatusEntry,
} from '@qwen-code/sdk/daemon';
import {
  useSubagentDetails,
  type OpenSubagentDetails,
} from '../../subagentDetailsContext';
import { useTranscriptRenderMode } from '../../transcriptRenderMode';

// 【補足】このファイルの役割: ワークフロー（workflow）実行の各ディスパッチ（dispatch: ワークフロー内で
// 起動された個々のサブエージェント実行）をクリックしたときに、サブエージェント詳細パネルを開く
// コールバックを作る React フック。
// - 呼び出し元: messages/WorkflowExecutionView.tsx
// - 開く処理の実体は subagentDetailsContext の onOpen（コンテキスト経由で上位コンポーネントが提供）。
// - トランスクリプト用ビルドでは workflow-agent-details.transcript-stub.ts（no-op）に差し替えられる
//   （vite.lib.config.ts の TRANSCRIPT_STUBS）。

// 【補足】戻り値は「dispatch を受け取って詳細パネルを開く関数」。
// onOpenSubagent が明示的に渡されればそれを優先し、無ければコンテキストの onOpen を使う（`??` は
// null/undefined のときだけ右辺を採用する演算子。Java の Objects.requireNonNullElse に近い）。
export function useWorkflowAgentDetails(
  task: DaemonSessionWorkflowTaskStatus,
  onOpenSubagent?: OpenSubagentDetails,
): (dispatch: DaemonWorkflowDispatchStatusEntry) => void {
  const details = useSubagentDetails();
  const open = onOpenSubagent ?? details?.onOpen;
  const documentMode = useTranscriptRenderMode() === 'document';
  return (dispatch) => {
    // 【補足】詳細を開かない（早期 return する）条件:
    // 1. document モード（静的なドキュメントとして描画中）では操作 UI を出さない
    // 2. 履歴から復元したタスクで親セッション ID が無い → 詳細を取得する先が無い
    // 3. subagentId が無い、または queued（未開始）/ cached（キャッシュ結果の再利用で実行していない）
    //    → 開くべきサブエージェントのトランスクリプトが存在しない
    if (
      documentMode ||
      (task.isHistorical && !task.parentSessionId) ||
      !dispatch.subagentId ||
      dispatch.status === 'queued' ||
      dispatch.status === 'cached'
    )
      return;
    // 【補足】ワークフローの dispatch 情報を、通常の `agent` ツール呼び出し（ACPToolCall 相当）の
    // 形に変換して渡す。こうすることで、通常のサブエージェント呼び出しと同じ詳細パネルを再利用できる。
    // ステータスは running→in_progress、completed→completed、それ以外（failed/cancelled 等）→failed に対応付ける。
    open?.(
      {
        callId: dispatch.subagentId,
        toolName: 'agent',
        title: `Agent: ${dispatch.label}`,
        status:
          dispatch.status === 'running'
            ? 'in_progress'
            : dispatch.status === 'completed'
              ? 'completed'
              : 'failed',
        args: { description: dispatch.label, prompt: dispatch.prompt },
        rawOutput: {
          type: 'task_execution',
          workflowRunId: task.id,
          status: dispatch.status,
        },
        startTime: dispatch.startedAt ?? dispatch.queuedAt,
        endTime: dispatch.endedAt,
        wasCancelled: dispatch.status === 'cancelled',
      },
      task.parentSessionId,
    );
  };
}
