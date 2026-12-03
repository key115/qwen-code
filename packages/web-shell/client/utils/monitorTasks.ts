import type {
  DaemonSessionMonitorTaskStatus,
  DaemonSessionTaskStatus,
} from '@qwen-code/sdk/daemon';
import type { ACPToolCall } from '../adapters/types';

// 【補足】このファイルの役割: チャット中のツール呼び出し（ACPToolCall）と、
// デーモンが管理するバックグラウンドの「モニタータスク」（monitor: 長時間動くコマンド等を見張るタスク）
// を対応付ける。ツール呼び出しのカードに、対応するモニタータスクの状態を表示するために使う。
// 主な呼び出し元: App.tsx、components/ChatPane.tsx。

// 【補足】ツールの出力テキスト（rawOutput / subContent / content の各テキスト）を連結し、
// その中から "mon_" + 16 桁の 16 進数というモニター ID を探す。見つからなければ undefined。
function monitorIdFromTool(tool: ACPToolCall): string | undefined {
  const text = [
    typeof tool.rawOutput === 'string' ? tool.rawOutput : '',
    tool.subContent ?? '',
    ...(tool.content ?? []).map((item) => item.content?.text ?? ''),
  ].join('\n');
  return text.match(/\bmon_[a-f0-9]{16}\b/i)?.[0];
}

// 【補足】対応付けの手順:
// 1. タスク一覧から kind === 'monitor' のものだけに絞る（filter の型ガードで型も絞り込む）。
// 2. タスクの toolUseId がツールの callId と一致すれば、それを返す（確実な紐付け）。
// 3. 紐付け情報がない場合のフォールバックとして、ツール出力に書かれたモニター ID で探す。
//    ただし toolUseId を持たないタスクに限る（別のツールに紐付いたタスクを誤って拾わないため）。
export function findMonitorTaskForTool(
  tasks: readonly DaemonSessionTaskStatus[],
  tool: ACPToolCall,
): DaemonSessionMonitorTaskStatus | undefined {
  const monitors = tasks.filter(
    (task): task is DaemonSessionMonitorTaskStatus => task.kind === 'monitor',
  );
  const linked = monitors.find((task) => task.toolUseId === tool.callId);
  if (linked) return linked;

  const monitorId = monitorIdFromTool(tool);
  return monitorId
    ? monitors.find(
        (task) => task.id === monitorId && task.toolUseId === undefined,
      )
    : undefined;
}
