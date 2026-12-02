/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonChannelsSnapshot,
  DaemonMcpDiscoveryState,
  DaemonSessionSummary,
  DaemonWorkspaceHooksStatus,
  DaemonWorkspaceMcpStatus,
  DaemonWorkspaceMemoryStatus,
  DaemonWorkspaceSkillsStatus,
  WorkspaceExtensionProjection,
} from '@qwen-code/sdk/daemon';
import type { useI18n } from '../../i18n';

// 【補足】このファイルの役割: サイドバーのワークスペース概要チップ（MCP・スキル・拡張機能・
// チャネル・コンテキスト・フック、セッション統計）のデータモデルと純粋関数を定義する。
// - summarize*(): デーモン API の応答（@qwen-code/sdk/daemon の型）を表示用の小さな集計値に変換
// - isOverviewFacetKnown / overviewFacetHasIssue: 「不明」と「0 件」の区別、警告色の判定
// - dropExpiredFacets / mergeOverviewSnapshots: ポーリング結果のマージと失効処理
// - formatOverviewValue / overviewDetail: チップの短い値とツールチップの詳細文を生成
// 主な呼び出し元: sidebar/useWorkspaceOverview.ts、sidebar/WorkspaceSection.tsx。
// 【補足】Translate は i18n の t() 関数の型。`ReturnType<typeof useI18n>['t']` で
// フックの戻り値型から t プロパティの型だけを取り出している（型レベルの演算）。
type Translate = ReturnType<typeof useI18n>['t'];

/**
 * Facets the sidebar can summarize per workspace. Each maps to one
 * workspace-qualified daemon route; the order here is the chip order.
 *
 * 日本語
 * サイドバーがワークスペースごとに集計できる項目（facet）。それぞれがワークスペース指定の
 * デーモンルート 1 つに対応し、ここでの並び順がチップの表示順になる。
 * 【補足】`as const` により配列はリテラル型の読み取り専用タプルになり、次行の
 * `(typeof X)[number]` で 'mcp' | 'skills' | ... というユニオン型を導出できる
 * （Java の enum に相当するものを値の配列から作る TypeScript の定番手法）。
 */
export const WORKSPACE_OVERVIEW_ITEMS = [
  'mcp',
  'skills',
  'extensions',
  'channels',
  'context',
  'hooks',
] as const;

export type WorkspaceOverviewItem = (typeof WORKSPACE_OVERVIEW_ITEMS)[number];

/** Hooks are opt-in: most workspaces have none and the chip would only add noise. （フックは明示的に要求した場合のみ: 大半のワークスペースにはフックが無く、チップはノイズにしかならない） */
export const DEFAULT_WORKSPACE_OVERVIEW_ITEMS: readonly WorkspaceOverviewItem[] =
  ['mcp', 'skills', 'extensions', 'channels', 'context'];

/** Management pages exposed inside the workspace `⋮` menu. （ワークスペースの `⋮` メニューから開ける管理ページ） */
export type WorkspaceMenuManagementTarget =
  | 'mcp'
  | 'skills'
  | 'extensions'
  | 'channels'
  | 'settings';

/** Management targets a workspace row or hover details popover can open. （ワークスペース行やホバー時の詳細ポップオーバーから開ける管理対象） */
export type WorkspaceManagementTarget =
  | WorkspaceMenuManagementTarget
  | 'context'
  | 'hooks';

export interface WorkspaceSessionStats {
  /** Sessions in the list the stats were computed from. （統計の計算元となったリスト内のセッション数） */
  total: number;
  /** Sessions with a prompt in flight. （プロンプトを処理中のセッション数） */
  running: number;
  /** Sessions blocked on the user (permission, question, other interaction). （ユーザー待ちで止まっているセッション数。権限確認・質問・その他の対話） */
  attention: number;
  /** The list was one page of a longer catalog, so `total` is a lower bound. （リストがより長い一覧の 1 ページ分だったため、`total` は下限値にすぎない） */
  truncated: boolean;
}

// 【補足】セッション一覧から実行中件数と「要対応」件数を数える。`?? 0` は null/undefined の
// ときだけ 0 を使う Null 合体演算子（Java の Objects.requireNonNullElse に近い）。
export function summarizeSessions(
  sessions: readonly DaemonSessionSummary[],
  truncated = false,
): WorkspaceSessionStats {
  let running = 0;
  let attention = 0;
  for (const session of sessions) {
    if (session.hasActivePrompt) running += 1;
    if (
      session.isWaitingForPermission ||
      session.isWaitingForUserQuestion ||
      (session.pendingInteractionCount ?? 0) > 0
    ) {
      attention += 1;
    }
  }
  return { total: sessions.length, running, attention, truncated };
}

/**
 * MCP, skills, context files and hooks are discovered by the workspace's ACP
 * child. While no child is live the daemon answers with an idle placeholder
 * (`initialized: false`, empty lists); that placeholder must render as
 * "unknown", never as zero.
 *
 * 日本語
 * MCP、スキル、コンテキストファイル、フックはワークスペースの ACP 子プロセスが検出する。
 * 子プロセスが動いていない間、デーモンはアイドル状態のプレースホルダー（`initialized: false`、
 * 空リスト）を返す。このプレースホルダーは「不明」として表示すべきで、決して 0 件と表示してはならない。
 * 【補足】ACP（Agent Client Protocol）子プロセス = ワークスペースごとにデーモンが起動するエージェント本体。
 */
export interface WorkspaceMcpSummary {
  initialized: boolean;
  discoveryState?: DaemonMcpDiscoveryState;
  configured: number;
  connected: number;
  /** Enabled servers the runtime reports as errored. （有効なサーバーのうち、ランタイムがエラーと報告したもの） */
  failed: number;
  disabled: number;
}

// 【補足】無効化されたサーバーは disabled にだけ数え、接続済み・失敗の集計からは除外する。
export function summarizeMcp(
  status: DaemonWorkspaceMcpStatus,
): WorkspaceMcpSummary {
  let connected = 0;
  let failed = 0;
  let disabled = 0;
  for (const server of status.servers) {
    if (server.disabled) {
      disabled += 1;
      continue;
    }
    if (server.mcpStatus === 'connected') connected += 1;
    if (server.status === 'error') failed += 1;
  }
  return {
    initialized: status.initialized,
    discoveryState: status.discoveryState,
    configured: status.servers.length,
    connected,
    failed,
    disabled,
  };
}

export interface WorkspaceSkillsSummary {
  initialized: boolean;
  total: number;
  enabled: number;
}

// 【補足】disabledReason を持たないスキルを「有効」とみなす。
export function summarizeSkills(
  status: DaemonWorkspaceSkillsStatus,
): WorkspaceSkillsSummary {
  return {
    initialized: status.initialized,
    total: status.skills.length,
    enabled: status.skills.filter((skill) => !skill.disabledReason).length,
  };
}

export interface WorkspaceExtensionsSummary {
  total: number;
  active: number;
}

export function summarizeExtensions(
  projection: WorkspaceExtensionProjection,
): WorkspaceExtensionsSummary {
  return {
    total: projection.extensions.length,
    active: projection.extensions.filter(
      (extension) => extension.effectiveActivation === 'enabled',
    ).length,
  };
}

export interface WorkspaceChannelsSummary {
  configured: number;
  /** Instances whose worker is connected (fully or partially). （ワーカーが接続済み（完全または部分的）のインスタンス数） */
  connected: number;
  failed: number;
}

export function summarizeChannels(
  snapshot: DaemonChannelsSnapshot,
): WorkspaceChannelsSummary {
  let connected = 0;
  let failed = 0;
  const instances = Object.values(snapshot.instances);
  for (const instance of instances) {
    const state = instance.runtime?.state;
    if (state === 'connected' || state === 'partial') connected += 1;
    else if (state === 'error') failed += 1;
  }
  return { configured: instances.length, connected, failed };
}

/**
 * Context files are read from disk by the daemon itself (no ACP child), so
 * the route always answers definitively: `initialized: false` is its way of
 * saying no context file exists, and renders as a count of 0.
 *
 * 日本語
 * コンテキストファイルはデーモン自身がディスクから読む（ACP 子プロセスは不要）ため、このルートは
 * 常に確定的な答えを返す: `initialized: false` は「コンテキストファイルが存在しない」という意味で、
 * 0 件として表示される。
 */
export interface WorkspaceContextSummary {
  initialized: boolean;
  fileCount: number;
  ruleCount: number;
}

export function summarizeContext(
  status: DaemonWorkspaceMemoryStatus,
): WorkspaceContextSummary {
  return {
    initialized: status.initialized,
    fileCount: status.fileCount,
    ruleCount: status.ruleCount,
  };
}

export interface WorkspaceHooksSummary {
  initialized: boolean;
  count: number;
  disabled: boolean;
  /** Hooks the trust gate withholds (reason 'untrusted'); older daemons omit the reason. （信頼ゲートによって保留されたフック数（理由 'untrusted'）。古いデーモンは理由を返さない） */
  untrusted: number;
}

export function summarizeHooks(
  status: DaemonWorkspaceHooksStatus,
): WorkspaceHooksSummary {
  return {
    initialized: status.initialized,
    count: status.hooks.length,
    disabled: status.disabled,
    untrusted: status.hooks.filter(
      (hook) => !hook.enabled && hook.disabledReason === 'untrusted',
    ).length,
  };
}

/**
 * One workspace's facet summaries. A facet is `undefined` when it was not
 * requested or its fetch failed (older daemon without the route, network
 * blip); the hook keeps the previous value of a facet across a transient
 * failure so a chip does not blank for a whole poll interval.
 *
 * 日本語
 * 1 つのワークスペースの facet 集計値の集合。要求されなかった、または取得に失敗した
 * （そのルートが無い古いデーモン、ネットワークの瞬断）facet は `undefined` になる。フック
 * （useWorkspaceOverview）は一時的な失敗の間も facet の前回値を保持するので、ポーリング間隔の
 * 間ずっとチップが空になることはない。
 */
export interface WorkspaceOverviewSnapshot {
  mcp?: WorkspaceMcpSummary;
  skills?: WorkspaceSkillsSummary;
  extensions?: WorkspaceExtensionsSummary;
  channels?: WorkspaceChannelsSummary;
  context?: WorkspaceContextSummary;
  hooks?: WorkspaceHooksSummary;
  fetchedAt: number;
}

/**
 * Facets the workspace's ACP child discovers, which stay unknown until it
 * reports; extensions, channels and context files are answered by the daemon
 * itself and are known as soon as the route responds.
 *
 * 日本語
 * ワークスペースの ACP 子プロセスが検出する facet。子プロセスが報告するまで不明のまま。
 * 拡張機能・チャネル・コンテキストファイルはデーモン自身が答えるので、ルートが応答した時点で判明する。
 */
export function isRuntimeDiscoveredFacet(item: WorkspaceOverviewItem): boolean {
  return item === 'mcp' || item === 'skills' || item === 'hooks';
}

/**
 * Whether a facet carries a countable value. Runtime-discovered facets are
 * unknown until the ACP child reports `initialized`; the rest are known as
 * soon as the daemon answers.
 *
 * 日本語
 * facet が数えられる値を持っているかどうか。ランタイム検出の facet は ACP 子プロセスが
 * `initialized` を報告するまで不明。それ以外はデーモンが応答した時点で判明する。
 */
export function isOverviewFacetKnown(
  snapshot: WorkspaceOverviewSnapshot | undefined,
  item: WorkspaceOverviewItem,
): boolean {
  if (!snapshot) return false;
  switch (item) {
    case 'mcp':
      return snapshot.mcp?.initialized === true;
    case 'skills':
      return snapshot.skills?.initialized === true;
    case 'extensions':
      return snapshot.extensions !== undefined;
    case 'channels':
      return snapshot.channels !== undefined;
    case 'context':
      return snapshot.context !== undefined;
    case 'hooks':
      return snapshot.hooks?.initialized === true;
    default:
      return false;
  }
}

/** Facets that warrant the warning tone on their chip. （チップを警告色で表示すべき facet かどうか） */
export function overviewFacetHasIssue(
  snapshot: WorkspaceOverviewSnapshot | undefined,
  item: WorkspaceOverviewItem,
): boolean {
  if (!isOverviewFacetKnown(snapshot, item)) return false;
  switch (item) {
    case 'mcp': {
      const mcp = snapshot?.mcp;
      if (!mcp) return false;
      if (mcp.failed > 0) return true;
      // Discovery finished but some enabled server never came up.
      // 検出は完了したが、有効なサーバーの一部が起動しなかった。
      return (
        mcp.discoveryState === 'completed' &&
        mcp.connected < mcp.configured - mcp.disabled
      );
    }
    case 'channels':
      return (snapshot?.channels?.failed ?? 0) > 0;
    case 'hooks':
      return (snapshot?.hooks?.untrusted ?? 0) > 0;
    default:
      return false;
  }
}

/** Remove facets whose carry-over has expired, keeping everything else. （持ち越し期限が切れた facet を削除し、それ以外はそのまま残す） */
export function dropExpiredFacets(
  snapshot: WorkspaceOverviewSnapshot,
  expired: ReadonlySet<WorkspaceOverviewItem>,
): WorkspaceOverviewSnapshot {
  if (expired.size === 0) return snapshot;
  const trimmed: WorkspaceOverviewSnapshot = { fetchedAt: snapshot.fetchedAt };
  for (const item of WORKSPACE_OVERVIEW_ITEMS) {
    const value = snapshot[item];
    if (value !== undefined && !expired.has(item)) {
      Object.assign(trimmed, { [item]: value });
    }
  }
  return trimmed;
}

/**
 * Merge a fresh snapshot over the previous one, keeping a facet's last known
 * value when the new round did not answer for it — unless the facet is in
 * `expired`: a route that keeps failing (an older daemon after a rollback)
 * must eventually show as unavailable instead of a frozen count.
 *
 * 日本語
 * 新しいスナップショットを前回のものに上書きマージする。新しいラウンドが応答しなかった facet は
 * 最後に分かった値を保持する — ただし `expired` に含まれる facet は除く: 失敗し続けるルート
 * （ロールバック後の古いデーモンなど）は、固まった件数ではなく最終的に「利用不可」と表示すべきだから。
 * 【補足】呼び出し元: useWorkspaceOverview.ts の reload()。requested に含まれない facet は結果から外れる。
 */
export function mergeOverviewSnapshots(
  previous: WorkspaceOverviewSnapshot | undefined,
  next: WorkspaceOverviewSnapshot,
  requested: ReadonlySet<WorkspaceOverviewItem>,
  expired: ReadonlySet<WorkspaceOverviewItem> = new Set(),
): WorkspaceOverviewSnapshot {
  if (!previous) return next;
  const merged: WorkspaceOverviewSnapshot = { fetchedAt: next.fetchedAt };
  for (const item of WORKSPACE_OVERVIEW_ITEMS) {
    if (!requested.has(item)) continue;
    const value =
      next[item] ?? (expired.has(item) ? undefined : previous[item]);
    // Facet keys and their summary types line up one-to-one; the loop is
    // over the literal union, so assigning through Object.assign only
    // sidesteps the per-key narrowing TypeScript cannot express here.
    // facet のキーと集計型は 1 対 1 に対応している。ループはリテラルのユニオン型を回るので、
    // Object.assign で代入しているのは、TypeScript がここでは表現できないキーごとの型の絞り込みを
    // 回避するためだけである。
    if (value !== undefined) Object.assign(merged, { [item]: value });
  }
  return merged;
}

/** The short value printed for a facet, or `undefined` while it is unknown. （チップに表示する facet の短い値。不明な間は `undefined`） */
export function formatOverviewValue(
  snapshot: WorkspaceOverviewSnapshot | undefined,
  item: WorkspaceOverviewItem,
): string | undefined {
  if (!isOverviewFacetKnown(snapshot, item) || !snapshot) return undefined;
  switch (item) {
    case 'mcp': {
      const mcp = snapshot.mcp!;
      const enabled = mcp.configured - mcp.disabled;
      return enabled === 0 ? '0' : `${mcp.connected}/${enabled}`;
    }
    case 'skills':
      return String(snapshot.skills!.enabled);
    case 'extensions': {
      const ext = snapshot.extensions!;
      return ext.active === ext.total
        ? String(ext.total)
        : `${ext.active}/${ext.total}`;
    }
    case 'channels': {
      const ch = snapshot.channels!;
      return ch.configured === 0 ? '0' : `${ch.connected}/${ch.configured}`;
    }
    case 'context':
      return String(snapshot.context!.fileCount);
    case 'hooks':
      // The value stays language-neutral; the localized withheld count and
      // remedy live in overviewDetail's tooltip.
      // 値自体は言語に依存しない形にしておく。ローカライズされた保留件数と対処法は
      // overviewDetail のツールチップ側に置く。
      return String(snapshot.hooks!.count);
    default:
      return undefined;
  }
}

/** The long form of a facet's value, used as the tooltip row's title. （facet の値の詳細表記。ツールチップの行タイトルとして使う） */
export function overviewDetail(
  t: Translate,
  snapshot: WorkspaceOverviewSnapshot,
  item: WorkspaceOverviewItem,
): string {
  switch (item) {
    case 'mcp': {
      const mcp = snapshot.mcp!;
      return t('sidebar.overview.mcpDetail', {
        configured: mcp.configured,
        connected: mcp.connected,
        failed: mcp.failed,
        disabled: mcp.disabled,
      });
    }
    case 'skills': {
      const skills = snapshot.skills!;
      return t('sidebar.overview.skillsDetail', {
        total: skills.total,
        enabled: skills.enabled,
      });
    }
    case 'extensions': {
      const ext = snapshot.extensions!;
      return t('sidebar.overview.extensionsDetail', {
        total: ext.total,
        active: ext.active,
      });
    }
    case 'channels': {
      const ch = snapshot.channels!;
      return t('sidebar.overview.channelsDetail', {
        configured: ch.configured,
        connected: ch.connected,
        failed: ch.failed,
      });
    }
    case 'context': {
      const ctx = snapshot.context!;
      return t('sidebar.overview.contextDetail', {
        files: ctx.fileCount,
        rules: ctx.ruleCount,
      });
    }
    case 'hooks': {
      const hooks = snapshot.hooks!;
      if (hooks.disabled) {
        return t('sidebar.overview.hooksDisabled', { count: hooks.count });
      }
      return hooks.untrusted > 0
        ? t('sidebar.overview.hooksUntrusted', {
            count: hooks.count,
            untrusted: hooks.untrusted,
          })
        : t('sidebar.overview.hooksDetail', { count: hooks.count });
    }
    default:
      return '';
  }
}
