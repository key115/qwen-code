import type {
  DaemonSessionTaskWithWorkflowStatus,
  DaemonSessionWorkflowTaskStatus,
} from '@qwen-code/sdk/daemon';
import type { ACPToolCall } from '../adapters/types';

// 【補足】このファイルの役割: チャット中のツール呼び出し（ACPToolCall）と、デーモンが管理する
// ワークフロータスク（バックグラウンド実行中のワークフロー）を対応付ける。
// components/messages/ToolGroup.tsx が findWorkflowTaskForTool() を呼び、ワークフロー起動ツールの
// 表示にそのタスクの実行グラフや進捗を出すのに使う。

// 【補足】ツールの出力テキストからワークフローの run ID を推定して取り出す。
// rawOutput（文字列または JSON）・subContent・content の各テキストを連結し、次の順で正規表現検索:
//   1. JSON の "runId": "..."  2. "Run ID: xxx"  3. "Workflow xxx started" / "Workflow xxx — ..."
// どれにも当たらなければ、実行中の再開（resume）呼び出しに限り引数 resumeFromRunId を返す。
function workflowRunIdFromTool(tool: ACPToolCall): string | undefined {
  const rawOutput = (() => {
    if (typeof tool.rawOutput === 'string') return tool.rawOutput;
    if (!tool.rawOutput) return '';
    try {
      return JSON.stringify(tool.rawOutput);
    } catch {
      return '';
    }
  })();
  const text = [
    rawOutput,
    tool.subContent ?? '',
    ...(tool.content ?? []).map((item) => item.content?.text ?? ''),
  ].join('\n');
  const runId =
    text.match(/"runId"\s*:\s*"([^"]+)"/)?.[1] ??
    text.match(/\bRun ID:\s*([^\s]+)/i)?.[1] ??
    text.match(/\bWorkflow\s+([^\s]+)\s+(?:started|—|-)/i)?.[1];
  if (runId) return runId;
  // Only while the call is still live. The argued use is pairing an ACTIVE
  // resume with its run before live output arrives, where the resumed run
  // registers under the same id. A TERMINAL call carrying no run identity
  // in its text is the never-registered case — a compile error or a
  // cancel-before-start — and returning the SOURCE run there would render
  // that run's graph as this failed call's detail instead of its error.
  //
  // 日本語
  // 呼び出しがまだ実行中の場合に限る。想定している用途は、実行中（ACTIVE）の再開呼び出しを、
  // ライブ出力が届く前にその run と対応付けること（再開された run は同じ ID で登録される）。
  // 一方、テキストに run の識別情報を持たない終了済み（TERMINAL）の呼び出しは、
  // 一度も登録されなかったケース（コンパイルエラーや開始前キャンセル）であり、そこで再開元（SOURCE）
  // の run を返すと、この失敗した呼び出しの詳細としてエラーではなく元 run のグラフが表示されてしまう。
  const active = tool.status === 'pending' || tool.status === 'in_progress';
  return active && typeof tool.args?.resumeFromRunId === 'string'
    ? tool.args.resumeFromRunId
    : undefined;
}

// 【補足】ツール呼び出しに対応するワークフロータスクを探す。
//   1. task.toolUseId がツールの callId と一致するもの（確実な紐付け）を優先。
//   2. 無ければ出力から推定した run ID と task.id が一致し、まだ toolUseId が無いものを探す
//      （他のツールに紐付いた task を横取りしないため）。
// `(task): task is DaemonSessionWorkflowTaskStatus => ...` は型ガード付きのコールバックで、
// find() の戻り値の型をワークフロー用の型に絞り込む。
export function findWorkflowTaskForTool(
  tasks: readonly DaemonSessionTaskWithWorkflowStatus[],
  tool: ACPToolCall,
): DaemonSessionWorkflowTaskStatus | undefined {
  const linked = tasks.find(
    (task): task is DaemonSessionWorkflowTaskStatus =>
      task.kind === 'workflow' && task.toolUseId === tool.callId,
  );
  if (linked) return linked;
  const runId = workflowRunIdFromTool(tool);
  if (!runId) return undefined;
  return tasks.find(
    (task): task is DaemonSessionWorkflowTaskStatus =>
      task.kind === 'workflow' &&
      task.id === runId &&
      task.toolUseId === undefined,
  );
}
