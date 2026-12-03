import type { ACPToolCall, Message } from '../adapters/types';
import {
  backgroundShellTaskId,
  isBackgroundSubAgentToolCall,
} from '../adapters/toolClassification';
import { isWorkflowToolName } from '../components/messages/toolFormatting';
import { isAutomaticTriggerSource } from './automatic-trigger.js';

// 【補足】このファイルの役割: チャット履歴（transcript）に含まれるツール呼び出しを走査し、
// バックグラウンドタスク（バックグラウンドのシェル、monitor、workflow、バックグラウンドのサブエージェント）や
// スケジュールタスク（cron / loop）の「変化検出用キー」と「実行中かどうか」を求める。
// 呼び出し元: App.tsx と components/ChatPane.tsx の useMemo。キーが変わったらタスク一覧を再取得し、
// 実行中のタスクがある間だけポーリングを続ける、という判断に使われる。
// ※ Java でいう hashCode 的な「変化検出キー」を文字列で作り、React の依存配列で比較させる手法。

// 【補足】このツール呼び出しがバックグラウンドタスクを生むかを判定する。
//   - monitor / workflow ツールは常にバックグラウンドタスク
//   - 結果からバックグラウンドシェルのタスク ID が取れるもの
//   - シェル系ツール（shell/bash/run_shell_command/exec）で引数 is_background=true のもの
function isBackgroundTaskToolCall(tool: ACPToolCall): boolean {
  const name = tool.toolName.toLowerCase();
  if (name === 'monitor' || name === 'workflow') return true;
  if (backgroundShellTaskId(tool) !== undefined) return true;
  if (tool.args?.is_background !== true) return false;
  return (
    name === 'shell' ||
    name === 'bash' ||
    name === 'run_shell_command' ||
    name === 'exec'
  );
}

/** Walk every background task tool call in the transcript, in order. （transcript 内のバックグラウンドタスク系ツール呼び出しを、出現順にすべて訪問する） */
// 【補足】ツール呼び出しはサブエージェント内でさらにツールを呼ぶ（subTools）入れ子構造なので、再帰で辿る。
// tool_group 以外のメッセージ（ユーザー/アシスタントのテキスト）はツールを含まないので飛ばす。
function forEachBackgroundTaskToolCall(
  messages: readonly Message[],
  visitTool: (tool: ACPToolCall) => void,
): void {
  const visit = (tools: readonly ACPToolCall[]) => {
    for (const tool of tools) {
      if (
        isBackgroundTaskToolCall(tool) ||
        isBackgroundSubAgentToolCall(tool)
      ) {
        visitTool(tool);
      }
      if (tool.subTools) visit(tool.subTools);
    }
  };
  for (const message of messages) {
    if (message.role !== 'tool_group') continue;
    visit(message.tools);
  }
}

/**
 * Change-detection key only. `callId` is unconstrained text, so the
 * rendering is not injective and the key must never be parsed back —
 * ask {@link hasActiveTaskActivity} for the activity fact instead.
 *
 * 日本語
 * 変化検出専用のキー。`callId` は制約のない任意テキストなので、この文字列表現は単射ではない
 * （異なる状態が同じ文字列になり得る）。そのためキーを解析して元の情報に戻してはいけない —
 * 実行中かどうかは {@link hasActiveTaskActivity} に問い合わせること。
 * 【補足】形式は `callId:status|callId:status|...`。ステータスが変わるとキーが変わり、
 * App.tsx がそれを見てバックグラウンドタスク一覧を再取得する。
 */
export function getTaskActivityKey(messages: readonly Message[]): string {
  const parts: string[] = [];
  forEachBackgroundTaskToolCall(messages, (tool) => {
    parts.push(`${tool.callId}:${tool.status}`);
  });
  return parts.join('|');
}

/**
 * Whether any background task tool call is still running.
 *
 * Derived from the same walk as the key rather than by re-parsing it: a
 * callId containing `:in_progress|` renders a key that any such regex
 * reads as active, which pins both polling stop conditions open for the
 * life of the view.
 *
 * 日本語
 * 実行中のバックグラウンドタスク系ツール呼び出しが 1 つでもあるか。
 *
 * キーを再解析するのではなく、キーと同じ走査から導出している: callId に `:in_progress|` を含むと、
 * そのような正規表現は常に「実行中」と読んでしまい、ポーリングの 2 つの停止条件がビューの生存期間中
 * ずっと満たされなくなる（＝ポーリングが止まらない）。
 */
export function hasActiveTaskActivity(
  messages: readonly Message[],
  options: { workflowsEnabled?: boolean } = {},
): boolean {
  // With the workflows endpoint off, the hook polls `getTasks()`, whose
  // response structurally excludes workflow tasks — so a live workflow call
  // could never appear in a snapshot, and holding activity open on it makes
  // BOTH stop conditions unsatisfiable: the poll then runs every 3s for the
  // rest of the run (foreground runs cap at 30 minutes). Workflow calls are
  // simply unobservable in that mode, so they do not count.
  //
  // 日本語
  // workflows エンドポイントが無効のとき、フックは `getTasks()` をポーリングするが、その応答には
  // 構造上 workflow タスクが含まれない。そのため実行中の workflow 呼び出しはスナップショットに決して
  // 現れず、それを理由に「実行中」を保持すると 2 つの停止条件が両方とも満たせなくなる: ポーリングは
  // 実行が終わるまで 3 秒ごとに走り続ける（フォアグラウンド実行の上限は 30 分）。このモードでは
  // workflow 呼び出しは観測できないので、数えない。
  const countsWorkflows = options.workflowsEnabled === true;
  let active = false;
  forEachBackgroundTaskToolCall(messages, (tool) => {
    if (tool.status !== 'pending' && tool.status !== 'in_progress') return;
    if (!countsWorkflows && isWorkflowToolName(tool.toolName)) return;
    active = true;
  });
  return active;
}

// 【補足】スケジュールタスクを作成/削除/再起動するツール呼び出しか（cron_create, cron_delete, loop_wakeup）。
function isScheduledTaskToolCall(tool: ACPToolCall): boolean {
  const name = tool.toolName.toLowerCase();
  return (
    name === 'cron_create' || name === 'cron_delete' || name === 'loop_wakeup'
  );
}

/**
 * Change-detection key for cron/loop activity in a session's transcript.
 * Covers tool invocations and cron/loop-triggered user turns so live session
 * scheduled task views re-sync after creates, deletes, wakeups, and fires.
 *
 * 日本語
 * セッションの transcript における cron/loop の活動を検出するための変化検出キー。
 * ツール呼び出しと、cron/loop によって自動的に発火したユーザーターンの両方を含めるので、
 * ライブセッションのスケジュールタスク表示は、作成・削除・起床（wakeup）・発火の後に再同期される。
 * 【補足】自動発火ターンは `turn:<メッセージID>:<source>` としてキーに加える
 * （isAutomaticTriggerSource で cron/loop 由来の発言かを判定）。
 */
export function getScheduledTaskActivityKey(
  messages: readonly Message[],
): string {
  const parts: string[] = [];
  const visit = (tools: readonly ACPToolCall[]) => {
    for (const tool of tools) {
      if (isScheduledTaskToolCall(tool)) {
        parts.push(`${tool.callId}:${tool.status}`);
      }
      if (tool.subTools) visit(tool.subTools);
    }
  };
  for (const message of messages) {
    if (message.role === 'tool_group') {
      visit(message.tools);
    } else if (
      message.role === 'user' &&
      isAutomaticTriggerSource(message.source)
    ) {
      parts.push(`turn:${message.id}:${message.source}`);
    }
  }
  return parts.join('|');
}
