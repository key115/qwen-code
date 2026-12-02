/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Agent ツール（AgentTool, src/agents/subagent-tool.ts）が持つ
// 「どのエージェント種別が利用可能か」という情報だけを切り出した読み取り専用インターフェース。
// プロンプト生成（src/prompts/render-inputs.ts）や添付生成
// （src/attachments/generators/agent-generators.ts）が、AgentTool を直接 import せずに
// （循環 import を避けて）この情報を読むために使う。

/** One model-visible agent type in an Agent tool listing. （Agent ツールの一覧に載る、モデルから見えるエージェント種別 1 件。） */
export interface AgentListingEntry {
  name: string;
  description: string;
}

/**
 * The slice of the Agent tool that policy-aware prompt surfaces read: the
 * concrete instance's availability after allow/deny rules, `disallowedTools`,
 * and built-in capability preflight are applied.
 *
 * `AgentTool` declares `implements AgentPolicyView`, so renaming either member
 * breaks the build instead of silently degrading every reader to its fallback.
 *
 * 日本語
 * ポリシーを意識するプロンプト生成側が読む、Agent ツールの一部分（スライス）。
 * 具体的なインスタンスについて、allow/deny ルール・`disallowedTools`・組み込みの
 * 能力事前チェック（preflight）を適用した後の「利用可否」を表す。
 *
 * `AgentTool` は `implements AgentPolicyView` を宣言しているので、どちらかのメンバー名を
 * 変更するとビルドが失敗する。こうしておけば、読み手すべてが黙ってフォールバック動作に
 * 劣化してしまうことを防げる。
 */
export interface AgentPolicyView {
  getAvailableAgentListing(modelId?: string): AgentListingEntry[];
  isAgentTypeAvailable(agentType: string): boolean;
}

/**
 * Narrows an entry obtained from a `ToolRegistry` to {@link AgentPolicyView}.
 *
 * Structural rather than `instanceof`: readers live below `AgentTool` in the
 * import graph. Both members are checked here, so callers get either a fully
 * usable view or `undefined` — a partially-implemented tool must not leave each
 * reader to invent its own per-member fallback.
 *
 * 日本語
 * `ToolRegistry` から取得したエントリを {@link AgentPolicyView} に絞り込む（narrowing）。
 *
 * `instanceof` ではなく構造的（structural）に判定する。読み手は import の依存グラフ上で
 * `AgentTool` より下層にあるため、クラスを import できないからである。ここで両メンバーを
 * 確認するので、呼び出し側は「完全に使えるビュー」か `undefined` のどちらかを受け取る。
 * 一部だけ実装されたツールのせいで、読み手ごとにメンバー単位のフォールバックを
 * 考えさせるべきではない。
 *
 * 【補足】TypeScript は構造的型付け（ダックタイピングに近い）なので、Java のように
 * 「宣言したインターフェースを実装しているか」ではなく「必要なメソッドを持つか」で判定できる。
 * `Partial<T>` は全プロパティを省略可能にした型。
 */
export function asAgentPolicyView(
  tool: unknown,
): AgentPolicyView | undefined {
  const candidate = tool as Partial<AgentPolicyView> | null | undefined;
  return typeof candidate?.getAvailableAgentListing === 'function' &&
    typeof candidate.isAgentTypeAvailable === 'function'
    ? (candidate as AgentPolicyView)
    : undefined;
}
