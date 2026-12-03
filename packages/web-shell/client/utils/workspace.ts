/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonCapabilities,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';

// 【補足】このファイルの役割: デーモン（バックエンドプロセス）に登録された複数ワークスペースを
// UI で扱うための小さな関数群（ラベル生成、重複ラベルの区別、マルチワークスペース判定、
// セッション一覧のマージ、エージェント協調機能の有効判定）。
// 主な呼び出し元: components/SessionOverviewPanel.tsx、components/channels/*、
// components/agents/AgentsManagerPage.tsx、App.tsx など。

// 【補足】デーモンの capabilities.features に含まれる「エージェント協調」機能フラグ名。
const AGENT_COLLABORATION_FEATURE = 'agent_collaboration_v1';

// 【補足】指定ワークスペースでエージェント協調（agent collaboration）機能が使えるかを判定する。
//   1. デーモンが機能フラグを広告していなければ false。
//   2. どのワークスペースも agentCollaborationEnabled を持っていない（古いデーモン）なら true。
//   3. cwd 未指定なら「どれか 1 つでも有効」なら true。
//   4. cwd 指定ならそのワークスペースの値が true のときだけ true。
export function isAgentCollaborationEnabledForWorkspace(
  capabilities: DaemonCapabilities | undefined,
  cwd: string | undefined,
): boolean {
  if (!capabilities?.features?.includes(AGENT_COLLABORATION_FEATURE)) {
    return false;
  }
  const workspaces = capabilities.workspaces;
  if (
    !workspaces?.some((entry) => entry.agentCollaborationEnabled !== undefined)
  ) {
    return true;
  }
  if (!cwd) {
    return workspaces.some((entry) => entry.agentCollaborationEnabled === true);
  }
  return (
    workspaces.find((entry) => entry.cwd === cwd)?.agentCollaborationEnabled ===
    true
  );
}

/**
 * Last path segment of an absolute workspace cwd, for a compact per-workspace
 * label (e.g. `/home/me/projects/api` → `api`). Falls back to the full path when
 * it has no segments.
 *
 * 日本語
 * ワークスペースの絶対パス cwd の最後の要素を返す。ワークスペースごとの短いラベル用
 * （例: `/home/me/projects/api` → `api`）。要素が無い場合（`/` など）はパス全体を返す。
 * 【補足】区切りは `/` と `\` の両方を扱う（Windows パス対応）。
 */
export function workspaceBasename(cwd: string): string {
  const parts = cwd.split(/[\\/]+/).filter(Boolean);
  return parts.at(-1) ?? cwd;
}

// 【補足】SSH 先のリモートワークスペース用ラベル（`host:port:directory`、port 省略時は `host:directory`）。
export function sshWorkspaceLabel(
  ssh: NonNullable<DaemonWorkspaceCapability['ssh']>,
): string {
  return `${ssh.host}${ssh.port === undefined ? '' : `:${ssh.port}`}:${ssh.directory}`;
}

// 【補足】ワークスペースの表示名。優先順位: ユーザー設定の displayName → SSH ラベル → パスの末尾。
// `||` を使っているので空白だけの displayName も「未設定」扱いになる。
export function workspaceLabel(
  workspace: Pick<DaemonWorkspaceCapability, 'cwd' | 'displayName' | 'ssh'>,
): string {
  return (
    workspace.displayName?.trim() ||
    (workspace.ssh
      ? sshWorkspaceLabel(workspace.ssh)
      : workspaceBasename(workspace.cwd))
  );
}

// 【補足】cwd だけ分かっている場合のラベル。登録済みワークスペース一覧にあればその表示名、
// 無ければパスの末尾を使う。
export function workspaceLabelForCwd(
  cwd: string,
  workspaces:
    | readonly Pick<DaemonWorkspaceCapability, 'cwd' | 'displayName' | 'ssh'>[]
    | undefined,
): string {
  const workspace = workspaces?.find((entry) => entry.cwd === cwd);
  return workspace ? workspaceLabel(workspace) : workspaceBasename(cwd);
}

/**
 * Suffix the parent directory onto labels that collide inside one list.
 * Two daemons — or one daemon with two checkouts — frequently register the
 * same basename (`qwen-code` everywhere); the menu must tell them apart by
 * the workspace's own location, not only by tooltip or host badge.
 *
 * 日本語
 * 同じリスト内でラベルが衝突したものに、親ディレクトリ名を後ろに付ける。
 * 2 つのデーモン（または 1 つのデーモンに 2 つのチェックアウト）が同じ末尾名
 * （どこでも `qwen-code`）を登録することはよくあり、メニューではツールチップやホストバッジだけでなく、
 * ワークスペース自身の場所で見分けられなければならない。
 * 【補足】例: `/a/x/qwen-code` と `/b/y/qwen-code` → `qwen-code (x)` と `qwen-code (y)`。
 * ジェネリクス `<T extends { label; cwd }>` により、label と cwd を持つ任意の型の配列をそのまま
 * 受け取り、同じ型で返す（他のプロパティは保持される）。
 */
export function disambiguateWorkspaceLabels<
  T extends { label: string; cwd: string },
>(entries: readonly T[]): T[] {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    counts.set(entry.label, (counts.get(entry.label) ?? 0) + 1);
  }
  return entries.map((entry) => {
    if ((counts.get(entry.label) ?? 0) < 2) return entry;
    const parent = entry.cwd
      .split(/[\\/]+/)
      .filter(Boolean)
      .at(-2);
    return parent ? { ...entry, label: `${entry.label} (${parent})` } : entry;
  });
}

/**
 * True when the daemon advertises more than one registered workspace — i.e. the
 * multi-workspace session surfaces (per-workspace labels/tags) should show.
 * A single-workspace daemon omits `workspaces` (or lists just the primary), so
 * every workspace-scoped affordance stays hidden and the UI is unchanged.
 *
 * 日本語
 * デーモンが 2 つ以上のワークスペースを広告しているとき true。つまりマルチワークスペース向けの
 * 表示（ワークスペースごとのラベル/タグ）を出すべき状態。単一ワークスペースのデーモンは
 * `workspaces` を省略する（またはプライマリだけを列挙する）ので、ワークスペース関連の UI は
 * すべて隠れ、見た目は従来と変わらない。
 */
export function hasMultipleWorkspaces(
  capabilities: DaemonCapabilities | undefined,
): boolean {
  return (capabilities?.workspaces?.length ?? 0) > 1;
}

/**
 * Whether a session belongs to a workspace other than the primary one. Both cwds
 * are daemon-canonicalized, so a raw string compare is correct. Returns false
 * when either cwd is unknown (treat as primary) so single-workspace never tags.
 *
 * 日本語
 * セッションがプライマリ以外のワークスペースに属するかどうか。どちらの cwd もデーモン側で
 * 正規化済みなので、単純な文字列比較で正しい。どちらかの cwd が不明ならプライマリ扱いで false を
 * 返すので、単一ワークスペースではタグが付かない。
 * 【補足】`!!x` は値を boolean に変換する JavaScript の慣用句（空文字や undefined は false）。
 */
export function isNonPrimaryWorkspaceSession(
  workspaceCwd: string | undefined,
  primaryCwd: string | undefined,
): boolean {
  return !!workspaceCwd && !!primaryCwd && workspaceCwd !== primaryCwd;
}

/**
 * Merge the primary workspace's sessions with the sessions collected from other
 * workspaces into one list, keyed by `sessionId` (primary wins on the unlikely
 * id collision). Returns the primary list unchanged (same reference) when there
 * are no other-workspace sessions, so the single-workspace path is a no-op.
 *
 * 日本語
 * プライマリワークスペースのセッションと、他ワークスペースから集めたセッションを `sessionId` を
 * キーに 1 つのリストへマージする（まず起きない ID 衝突時はプライマリ優先）。他ワークスペースの
 * セッションが無ければプライマリのリストを（同じ参照のまま）返すので、単一ワークスペースでは何もしない。
 * 【補足】同じ参照を返すことで、React の useMemo/useEffect の依存比較（参照の同一性で判定）が
 * 変化なしと判断でき、不要な再描画を防げる。Map は挿入順を保つので並び順はプライマリ → 他の順。
 */
export function mergeSessionsById(
  primary: DaemonSessionSummary[],
  others: DaemonSessionSummary[],
): DaemonSessionSummary[] {
  if (others.length === 0) return primary;
  const byId = new Map<string, DaemonSessionSummary>();
  for (const session of primary) byId.set(session.sessionId, session);
  for (const session of others) {
    if (!byId.has(session.sessionId)) byId.set(session.sessionId, session);
  }
  return [...byId.values()];
}
