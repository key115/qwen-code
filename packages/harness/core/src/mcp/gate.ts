/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Single decision point for "may this MCP server be used in this session".
//
// Core ships a settings-only gate. A product pool can install a different
// implementation before `McpManager.init()`; the MCP runtime then only
// consumes a decision and never learns what produced it.
//
// Scope is deliberately narrow: the server's config plus the two settings lists.
// The user-disable dimensions (session toggle, persisted `disabled` flag) are
// resolved by the caller, which owns the async enablement callbacks, and are
// not part of this decision.
//
// 日本語
// 「この MCP サーバーをこのセッションで使ってよいか」を決める唯一の判断ポイント。
//
// core には設定（settings）だけを見るゲートが同梱されている。製品側のプールは `McpManager.init()` より前に
// 別の実装を差し込める。MCP ランタイムは判断結果を受け取るだけで、何がそれを決めたかは知らない。
//
// 対象範囲は意図的に狭くしている: サーバーの設定と 2 つの設定リスト（許可リスト・除外リスト）だけ。
// ユーザーによる無効化（セッション内のトグル、永続化された `disabled` フラグ）は、非同期の有効化コールバックを
// 持つ呼び出し側が解決するもので、この判断には含まれない。
//
// 【補足】このファイルの役割: ゲート（McpServerGate）のインターフェース、判断結果の型、既定実装
// McpSettingsGate を定義する。McpManager（mcpManager.ts）がゲートを生成し、
// sessionMcpManager/sessionMcpManager.ts が各サーバーの接続前に evaluate() を呼んでブロック可否を決める。
// 企業ポリシーなどでサーバーを禁止する仕組みの入口であり、セキュリティ上重要。

import type { MCPServerConfig } from './mcpServerConfig.js';

/**
 * Shown when a gate denies without supplying its own wording, and the text a
 * blocked tool call surfaces when no per-server detail was recorded.
 *
 * 日本語
 * ゲートが独自の文言なしに拒否したときに表示する文言。また、サーバー個別の詳細が記録されていない場合に、
 * ブロックされたツール呼び出しが返すテキストでもある。
 */
export const MCP_POLICY_BLOCKED_MESSAGE =
  'This MCP server has been blocked by policy. Contact your administrator.';

/**
 * The only deny reasons core names, because they are the only ones it reacts to
 * differently: a settings-list block is recorded for the UI's blocked list.
 *
 * Every other reason a gate returns is treated as a policy block, and an
 * unrecognized reason still fails closed — a decision is never downgraded just
 * because the runtime does not know the reason.
 *
 * 日本語
 * core が名前を知っている拒否理由はこの 2 つだけ。挙動を変えるのがこの 2 つだけだからである:
 * 設定リストによるブロックは、UI のブロック一覧に表示するため記録される。
 *
 * ゲートが返すそれ以外の理由はすべてポリシーによるブロックとして扱い、未知の理由でも
 * 安全側（fail closed = 拒否）に倒す。ランタイムが理由を知らないからといって判断を緩めることはない。
 */
export const MCP_GATE_DENY_ALLOWLIST = 'allowlist';
export const MCP_GATE_DENY_EXCLUDELIST = 'excludelist';

export const MCP_GATE_LIST_DENY_REASONS: readonly string[] = [
  MCP_GATE_DENY_ALLOWLIST,
  MCP_GATE_DENY_EXCLUDELIST,
];

// 【補足】判断結果の型。`allowed` の true/false で形が変わる「判別可能なユニオン型（discriminated union）」。
// `if (decision.allowed)` で分岐すると、TypeScript が自動的に型を絞り込み（narrowing）、
// false 側では `reason` が必ず存在するものとして扱える（Java の sealed interface + パターンマッチに近い）。
export type McpGateDecision =
  | {
      readonly allowed: true;
      readonly reason?: string;
    }
  | {
      readonly allowed: false;
      readonly reason: string;
      /** User-facing explanation. Falls back to {@link MCP_POLICY_BLOCKED_MESSAGE}. */
      // （ユーザー向けの説明。省略時は MCP_POLICY_BLOCKED_MESSAGE が使われる）
      readonly detail?: string;
    };

// 【補足】判断に必要な入力。permissionAliases はサーバー名の別名（同じサーバーを別名でも許可/除外できる）。
export interface McpGateRequest {
  readonly config: MCPServerConfig;
  readonly serverName: string;
  readonly permissionAliases?: readonly string[];
  /** `mcp.allowed` from the merged settings view. Empty means "no allowlist". */
  // （マージ済み設定の `mcp.allowed`。空配列は「許可リストなし＝制限しない」を意味する）
  readonly allowList: readonly string[];
  /** `mcp.excluded` from the merged settings view. */
  // （マージ済み設定の `mcp.excluded`）
  readonly excludeList: readonly string[];
}

export interface McpServerGate {
  evaluate(request: McpGateRequest): McpGateDecision;

  /**
   * Awaited once during Config initialization, before any `evaluate`. Lets a
   * gate warm up from cache so the first decision is not made against an empty
   *
   * 日本語
   * Config の初期化中、`evaluate` より前に 1 回だけ await される。ゲートがキャッシュから事前準備できるので、
   * 最初の判断が空のポリシーに対して行われることがない。
   * policy.
   */
  initialize?(): Promise<void>;

  /**
   * Begin background refresh. `onPolicyChanged` asks the MCP runtime to
   * re-evaluate every known server, so a policy that flips mid-session takes
   * effect without a restart.
   *
   * 日本語
   * バックグラウンドでの更新を開始する。`onPolicyChanged` は MCP ランタイムに既知の全サーバーの再評価を依頼する
   * コールバックで、セッション中にポリシーが変わっても再起動なしで反映される。
   */
  start?(onPolicyChanged: () => void | Promise<void>): void;

  stop?(): void;
}

// 【補足】拒否時にユーザーへ見せる文言を返す。許可なら空文字。detail がなければ既定の文言。
export function gateDenyMessage(decision: McpGateDecision): string {
  if (decision.allowed) return '';
  return decision.detail ?? MCP_POLICY_BLOCKED_MESSAGE;
}

/**
 * Whether a denial came from something other than the settings lists. Drives
 * which recovery the runtime applies and whether a transport diagnostic should
 * be suppressed in favour of the gate's own wording.
 *
 * 日本語
 * 拒否が設定リスト以外（ホスト側のポリシー）によるものかどうか。ランタイムがどの復旧処理を行うか、
 * またトランスポートの診断メッセージを抑止してゲート自身の文言を優先するかを決めるのに使う。
 */
export function isHostPolicyDeny(decision: McpGateDecision): boolean {
  return (
    !decision.allowed && !MCP_GATE_LIST_DENY_REASONS.includes(decision.reason)
  );
}

/**
 * The settings-only gate: the `mcp.allowed` and `mcp.excluded` lists. This is
 * the complete policy when no other gate is supplied.
 *
 * Matching is exact and case-sensitive, which is what the MCP runtime has always
 * done. `canLoadServer` in the CLI's config layer matches the same lists
 * case-insensitively for `mcp list` / `mcp enable` output; unifying the two is
 * deliberate future work, not something to slip into a decoupling change,
 * because loosening allowlist matching here would admit servers that are
 * currently rejected.
 *
 * 日本語
 * 設定だけを見るゲート: `mcp.allowed` と `mcp.excluded` の 2 つのリスト。他のゲートが指定されなければ、
 * これがポリシーのすべてとなる。
 *
 * 照合は完全一致で大文字小文字を区別する。これは MCP ランタイムの従来からの挙動である。CLI の設定層にある
 * `canLoadServer` は `mcp list` / `mcp enable` の出力用に同じリストを大文字小文字を区別せずに照合している。
 * 両者の統一は意図的に将来の課題としており、分離のための変更にこっそり混ぜるべきものではない。
 * ここで許可リストの照合を緩めると、現在拒否されているサーバーが通ってしまうためである。
 *
 * 【補足】判定順序:
 * 1. 許可リストが空でなく、サーバー名（または別名）がどれも含まれていない → 'allowlist' で拒否
 * 2. サーバー名（または別名）のどれかが除外リストに含まれる → 'excludelist' で拒否
 * 3. それ以外 → 許可
 * つまり許可リストに載っていても除外リストに載っていれば拒否される（除外が優先）。
 */
export class McpSettingsGate implements McpServerGate {
  evaluate(request: McpGateRequest): McpGateDecision {
    const { serverName, allowList, excludeList } = request;

    const names = [serverName, ...(request.permissionAliases ?? [])];
    if (
      allowList.length > 0 &&
      !names.some((name) => allowList.includes(name))
    ) {
      return {
        allowed: false,
        reason: MCP_GATE_DENY_ALLOWLIST,
        detail: `Server '${serverName}' is not in mcp.allowed. Add it to settings.json mcp.allowed array to enable.`,
      };
    }

    if (names.some((name) => excludeList.includes(name))) {
      return {
        allowed: false,
        reason: MCP_GATE_DENY_EXCLUDELIST,
        detail: `Server '${serverName}' is blocked by mcp.excluded. Remove it from settings.json mcp.excluded array to enable.`,
      };
    }

    return { allowed: true };
  }
}
