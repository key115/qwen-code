import type { DaemonWorkspaceAgentSummary } from '@qwen-code/web-shell/daemon-react-sdk';

// 【補足】このファイルの役割: エージェント管理画面（AgentsManagerPage.tsx）用の
// 絞り込み・選択維持・編集可否判定などの純粋関数をまとめたもの。
// UI から切り離してテストしやすくするための分割（workspace-agents/agents-view-logic.ts の
// コメントでもこの分割方針に言及がある）。
// 主な呼び出し元: packages/web-shell/client/components/agents/AgentsManagerPage.tsx。
// エージェントの level は 'project'（ワークスペースの .qwen/agents）、'user'（ホームの ~/.qwen/agents）、
// 'builtin'、'extension'、'session' のいずれか（sdk-typescript/src/daemon/types.ts の DaemonAgentLevel）。

// 【補足】レベル絞り込みの値。'all' か、DaemonWorkspaceAgentSummary['level']（インデックスアクセス型で
// level プロパティの型＝DaemonAgentLevel を取り出したもの）のユニオン型。
export type AgentLevelFilter = 'all' | DaemonWorkspaceAgentSummary['level'];

// 【補足】選択状態として保持する最小限の情報（name と level の組）。
// Pick<T, K> は T から指定プロパティだけを抜き出した型を作るユーティリティ型。
// 同名エージェントが project と user の両方に存在し得るため、name だけでなく level も鍵にする。
export type AgentSelection = Pick<
  DaemonWorkspaceAgentSummary,
  'name' | 'level'
>;

// 【補足】検索文字列（大文字小文字を区別しない部分一致、名前のみ対象）とレベルでエージェント一覧を絞り込む。
// level の既定値 'all' はデフォルト引数（Java にはない構文）。
export function filterAgents(
  agents: readonly DaemonWorkspaceAgentSummary[],
  query: string,
  level: AgentLevelFilter = 'all',
): DaemonWorkspaceAgentSummary[] {
  const normalized = query.trim().toLowerCase();
  return agents.filter((agent) => {
    if (level !== 'all' && agent.level !== level) return false;
    if (!normalized) return true;
    return agent.name.toLowerCase().includes(normalized);
  });
}

// 【補足】一覧が再取得された後も、以前の選択（name + level）に一致するエージェントを探して選択を維持する。
// 見つからなければ（削除された等）null を返し、選択を解除させる。
// `?? null` は find が undefined を返した場合に null へ正規化する Null 合体演算子。
export function preserveAgentSelection(
  selection: AgentSelection | null,
  agents: readonly DaemonWorkspaceAgentSummary[],
): DaemonWorkspaceAgentSummary | null {
  if (!selection) return null;
  return (
    agents.find(
      (agent) =>
        agent.name === selection.name && agent.level === selection.level,
    ) ?? null
  );
}

// 【補足】user レベルのエージェントが、同名の project レベルのエージェントに上書き（override）されているかを判定する。
// project レベルが優先されるため、UI では「上書きされています」と表示するのに使う。
export function isOverridden(
  agent: DaemonWorkspaceAgentSummary,
  allAgents: readonly DaemonWorkspaceAgentSummary[],
): boolean {
  if (agent.level !== 'user') return false;
  return allAgents.some((a) => a.level === 'project' && a.name === agent.name);
}

// 【補足】編集・削除が可能かどうか。ファイルとして管理される project / user レベルで、
// かつ組み込みでないものだけが変更可能（builtin / extension / session は読み取り専用）。
export function canModifyAgent(agent: DaemonWorkspaceAgentSummary): boolean {
  return (
    (agent.level === 'project' || agent.level === 'user') && !agent.isBuiltin
  );
}

// 【補足】エージェントの level を、デーモン API の scope パラメータへ変換する。
// project → 'workspace'、user → 'global'、それ以外は undefined（scope 指定なし）。
// デーモン側は逆に scope を SubagentLevel に変換する（DaemonCreateAgentRequest の説明を参照）。
export function scopeForLevel(
  level: string,
): 'workspace' | 'global' | undefined {
  if (level === 'project') return 'workspace';
  if (level === 'user') return 'global';
  return undefined;
}
