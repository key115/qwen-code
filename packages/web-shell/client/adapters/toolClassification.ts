import type { ACPToolCall, PermissionRequest } from './types.js';

// 【補足】このファイルの役割: ツール呼び出し（ACPToolCall）や権限要求の「種類判定」を集めた純粋関数群。
// サブエージェント呼び出しか、バックグラウンド実行か、実行中か、バックグラウンドシェルか、などを判定し、
// UI の表示方法（並列エージェントのまとめ、状態バッジ等）を決めるのに使う。
// 主な呼び出し元: parallelAgentGrouping.ts、transcriptToMessages.ts、components/MessageList.tsx、
// components/artifacts/TurnCallsPanel.tsx。

// 【補足】値が「配列でないプレーンなオブジェクト」ならそのまま返し、それ以外は undefined。
// unknown 型の値を安全に Record として扱うための小さな型ガード的ヘルパー。
function getRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

// 【補足】汎用の 'tool_call' という名前で届いたツールは、入力（rawInput.name）に本当の名前が入っているので
// それを優先する。それ以外は toolName をそのまま返す。
export function resolveToolCallName(
  toolName: string | undefined,
  rawInput: unknown,
): string | undefined {
  const name = getRecord(rawInput)?.['name'];
  return toolName === 'tool_call' && typeof name === 'string' && name.trim()
    ? name
    : toolName;
}

// 【補足】権限要求が「ワークスペースを指定したサブセッション作成（create_sub_session 等）」かを判定する。
// 名前は小文字化・アンダースコア除去して比較するので create_sub_session / createSubSession どちらでも一致する。
export function isNamedSubSessionApproval(request: PermissionRequest): boolean {
  return (
    request.toolName?.toLowerCase().replaceAll('_', '') ===
      'createsubsession' && typeof request.rawInput?.workspace === 'string'
  );
}

// 【補足】まだ終わっていない（待機中・実行中）状態かどうか。'running' は型定義外だが古い形式との互換のため含む【推測】。
export function isActiveToolStatus(
  status: ACPToolCall['status'] | string,
): boolean {
  return (
    status === 'pending' || status === 'running' || status === 'in_progress'
  );
}

export type TerminalBackgroundAgentStatus =
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'canceled';

// 【補足】バックグラウンドエージェントが終端状態（完了・失敗・キャンセル）か。
// 戻り値の `status is ...` は TS の型述語（type predicate）で、true のとき呼び出し側で status の型が絞り込まれる。
// 'cancelled'（英式）と 'canceled'（米式）の両方の綴りを受け付ける。
export function isTerminalBackgroundAgentStatus(
  status: unknown,
): status is TerminalBackgroundAgentStatus {
  return (
    status === 'completed' ||
    status === 'failed' ||
    status === 'cancelled' ||
    status === 'canceled'
  );
}

export function hasActiveAgents(agents: readonly ACPToolCall[]): boolean {
  return agents.some((agent) => isActiveToolStatus(agent.status));
}

export function isTaskExecutionRaw(raw: unknown): boolean {
  return getRecord(raw)?.['type'] === 'task_execution';
}

// 【補足】サブエージェント（子エージェント）を起動するツール呼び出しか判定する。次のいずれかなら true:
//   ツール名が agent / task、サブツールやサブ出力を持つ、rawOutput.type が task_execution、
//   引数に subagent_type がある。ただし 'workflow' ツールは除外する。
export function isSubAgentToolCall(tool: ACPToolCall): boolean {
  const name = tool.toolName.toLowerCase();
  if (name === 'workflow') return false;
  if (name === 'agent' || name === 'task') return true;
  if (tool.subTools || tool.subContent) return true;
  if (isTaskExecutionRaw(tool.rawOutput)) return true;
  return Boolean(tool.args?.subagent_type);
}

// NOTE: This background-classification heuristic (top-level `agent` call, no
// explicit `run_in_background`, no `working_dir`, no named teammate) is the
// frozen compatibility path for frames lacking `executionMode` (older daemon
// frames, recordings made before the projection, and current-core
// blocked-spawn result frames). It must NOT be updated when the routing rule
// changes in core — the live rule lives in packages/core/src/tools/agent/
// agent.ts (`backgroundRequested`/`shouldRunInBackground`), and the desktop
// adapter that used to mirror it has been forked out of this repo. A
// divergence is intentional: `subagentConfig.background` and
// `agents.defaultBackground` are invisible here. Without `executionMode`, a
// foreground launch under defaultBackground: false can still appear background.
//
// 日本語
// 注意: このバックグラウンド判定のヒューリスティック（トップレベルの `agent` 呼び出しで、
// `run_in_background` 明示なし・`working_dir` なし・チームメイト名なし）は、`executionMode` を持たないフレーム
// （古い daemon のフレーム、投影導入前の録画、現行 core の「起動がブロックされた」結果フレーム）向けの
// 凍結された互換経路である。core 側でルーティング規則が変わっても更新してはならない。実際の規則は
// packages/core/src/tools/agent/agent.ts（`backgroundRequested` / `shouldRunInBackground`）にあり、
// それを模倣していたデスクトップ用アダプターはこのリポジトリから分離済み。ずれは意図的なもので、
// `subagentConfig.background` や `agents.defaultBackground` はここからは見えない。`executionMode` が無いと、
// defaultBackground: false の下でのフォアグラウンド起動がバックグラウンドに見えることもある。
export function isBackgroundSubAgentToolCall(tool: ACPToolCall): boolean {
  if (!isSubAgentToolCall(tool)) return false;
  if (tool.executionMode) return tool.executionMode === 'background';

  // Older daemon frames and recorded sessions do not include executionMode.
  // Preserve their existing argument/status inference as a compatibility path.
  // 古い daemon のフレームや録画済みセッションには executionMode が無い。
  // それらについては従来の「引数・状態からの推測」を互換経路として維持する。
  // 【補足】以下のいずれかならバックグラウンド扱い:
  //   1. rawOutput.status === 'background'（実行結果がそう言っている。最も信頼できる）
  //   2. run_in_background: true が明示されている
  //   3. 引数の形から既定でバックグラウンドになると推定できる（defaultsToBackground）
  const rawOutput = getRecord(tool.rawOutput);
  const name = tool.toolName.toLowerCase();
  const args = tool.args;
  const isTopLevelQwenAgent =
    name === 'agent' && tool.parentToolCallId === undefined;
  const defaultsToBackground =
    isTopLevelQwenAgent &&
    args !== undefined &&
    args?.run_in_background === undefined &&
    args?.working_dir === undefined &&
    args?.name === undefined &&
    // Args alone cannot distinguish an interactive detached fork from a
    // headless registry-backed fork. Keep the omitted-flag shape out of this
    // heuristic and trust rawOutput.status for the effective runtime mode.
    // 引数だけでは「対話型の切り離された fork」と「ヘッドレスなレジストリ管理の fork」を区別できない。
    // フラグ省略形の fork はこの推定から外し、実際の実行モードは rawOutput.status を信じる。
    (typeof args?.subagent_type !== 'string' ||
      args.subagent_type.toLowerCase() !== 'fork');
  const explicitlyBackground =
    args?.run_in_background === true &&
    (name !== 'agent' || isTopLevelQwenAgent);
  return (
    rawOutput?.['status'] === 'background' ||
    explicitlyBackground ||
    defaultsToBackground
  );
}

/**
 * 【補足】バックグラウンドエージェントの終了通知（status）を、元のツール呼び出し表示に反映した新しいオブジェクトを返す。
 * - status が終端状態でなければ元の tool をそのまま返す
 * - failed → 'failed'、completed → 'completed'
 * - キャンセル時: 通常は 'completed' 扱い（rawOutput.status = 'cancelled' で区別）。
 *   safeToolProjection のときは 'failed' + wasCancelled: true とし、文字列の rawOutput は { text } に包む
 * 元の tool は変更しない（スプレッド構文 `...` でコピーした新オブジェクトを返すイミュータブルな更新）。
 */
export function projectTerminalBackgroundAgentTool(
  tool: ACPToolCall,
  status: unknown,
  endTime?: number,
  safeToolProjection = false,
): ACPToolCall {
  if (!isTerminalBackgroundAgentStatus(status)) return tool;
  const cancelled = status === 'cancelled' || status === 'canceled';
  return {
    ...tool,
    status:
      status === 'failed' || (cancelled && safeToolProjection)
        ? 'failed'
        : 'completed',
    ...(endTime !== undefined ? { endTime } : {}),
    ...(cancelled && safeToolProjection ? { wasCancelled: true } : {}),
    ...(cancelled
      ? {
          rawOutput: {
            ...(safeToolProjection && typeof tool.rawOutput === 'string'
              ? { text: tool.rawOutput }
              : (getRecord(tool.rawOutput) ?? {})),
            status: 'cancelled',
          },
        }
      : {}),
  };
}

// 【補足】バックグラウンド実行されうるシェル系ツールの名前と、その出力テキストから
// バックグラウンドタスク ID（例: "Background shell bg_abc123" の bg_abc123）を取り出す正規表現。
const BACKGROUND_SHELL_NAMES = new Set([
  'shell',
  'bash',
  'run_shell_command',
  'exec',
]);
const BACKGROUND_SHELL_ID_PATTERN =
  /^(?:Background shell|Promoted to background:)\s+(bg_[\w-]+)/i;

// 【補足】シェルツールがバックグラウンドへ移ったとき、そのタスク ID を返す（失敗時・非シェルは undefined）。
// components/MessageList.tsx がバックグラウンドタスクの詳細表示へのリンクに使う。
export function backgroundShellTaskId(tool: ACPToolCall): string | undefined {
  if (
    tool.status === 'failed' ||
    !BACKGROUND_SHELL_NAMES.has(tool.toolName.toLowerCase())
  ) {
    return undefined;
  }
  return typeof tool.rawOutput === 'string'
    ? BACKGROUND_SHELL_ID_PATTERN.exec(tool.rawOutput)?.[1]
    : undefined;
}
