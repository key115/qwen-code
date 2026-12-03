/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Agent listing delta attachment generator.
 *
 * Announces the full agent list once (isInitial=true), then only emits
 * added/removed deltas on subsequent turns. State lives in
 * ctx.announcedAgentTypes.
 *
 * Post-compact: resetAgentListingDeltaState(ctx) clears the announced set so
 * the next turn re-announces the full list as isInitial=true.
 *
 * 日本語
 * エージェント一覧の差分（delta）添付（attachment）ジェネレーター。
 *
 * 最初に一度だけエージェント一覧全体を告知し（isInitial=true）、以降のターンでは
 * 追加・削除の差分だけを出力する。状態は ctx.announcedAgentTypes に保持される。
 *
 * 圧縮（compaction）後: resetAgentListingDeltaState(ctx) が告知済み集合をクリアし、
 * 次のターンで一覧全体を isInitial=true として再告知させる。
 */

// 【補足】このファイルの役割:
// - モデルに「どのサブエージェント（Agent ツールで起動できる type）が使えるか」を伝える
//   agent_listing_delta 添付と、ユーザー入力中の `@エージェント名` を検出する
//   agent_mention 添付を生成する。
// - getAgentListingDeltaAttachments() / processAgentMentions() は
//   attachments/get-attachments.ts の getAttachments() から毎ターン呼ばれる。
// - getAvailableAgentTypeNames() は plan-generators.ts（プランモード通知）や
//   compression-v2/post-compact-finalize.ts（圧縮後の再告知）でも使われる。
// - resetAgentListingDeltaState() は compression-v2/post-compact-finalize.ts から
//   圧縮後に呼ばれ、次ターンで一覧全体を再送させる。
// - 差分方式にする理由【推測】: 毎ターン全一覧を送るとトークンを浪費し、
//   システムプロンプトに入れると変化のたびにプロンプトキャッシュが無効になるため。

import {
  type AttachmentToolUseContext,
  type AttachmentExternalContext,
  AgentListingDeltaAttachment,
  AgentMentionAttachment,
} from '../types.js';
import { runLogger } from '../../utils/runLogger.js';
import { AGENT_TOOL_NAME } from '../../tools/tool-names.js';
import {
  asAgentPolicyView,
  type AgentListingEntry,
} from '../../agents/agent-policy-view.js';

/**
 * Matches existing bare `@AgentName` syntax. The attachment collector gives
 * registered agent mentions precedence over unquoted files of the same name.
 *
 * 日本語
 * 既存の素の `@AgentName` 構文にマッチする。添付収集側では、同名のクォートなし
 * ファイル参照よりも、登録済みエージェントへのメンションが優先される。
 *
 * 【補足】正規表現の意味: 行頭または空白の直後にある `@` と、それに続く
 * 英数字・`_`・`:`・`.`・`@`・`-` の並び（グループ 2 がエージェント名）。
 * `g` フラグ付きなので exec() を繰り返すと次のマッチへ進む（lastIndex を内部に持つ）。
 */
const AGENT_MENTION_PATTERN = /(^|[\s])@([\w:.@-]+)/g;

export type { AgentListingEntry };

/**
 * Returns the model-visible Agent listing for the concrete tool instance.
 * An empty array means the Agent tool or every type is unavailable; undefined
 * means the caller did not provide enough registry context to decide.
 *
 * 日本語
 * 具体的な Agent ツールのインスタンスから見て、モデルに見せてよいエージェント一覧を返す。
 * 空配列は「Agent ツール自体、またはすべての type が利用不可」を意味し、
 * undefined は「呼び出し側が判断に必要なレジストリ情報を渡さなかった」を意味する。
 *
 * 【補足】戻り値の 3 状態（一覧 / 空配列 / undefined）は呼び出し側で区別される。
 * 例えば getAgentListingDeltaAttachments() は undefined なら何もしない（状態も変えない）が、
 * 空配列なら「全エージェントが削除された」として removed 差分を出し得る。
 */
export function getPolicyFilteredAgentListing(
  externalContext?: AttachmentExternalContext,
): AgentListingEntry[] | undefined {
  const registry = externalContext?.agentRegistry;
  if (!registry) return undefined;

  const toolRegistry = externalContext?.toolRegistry;
  if (toolRegistry && !toolRegistry.hasToolEnabled(AGENT_TOOL_NAME)) {
    return [];
  }

  if (toolRegistry?.getTool) {
    const agentTool = asAgentPolicyView(toolRegistry.getTool(AGENT_TOOL_NAME));
    // When a concrete registry is available, never fall back to the raw agent
    // registry: doing so could advertise a type that this Agent tool cannot
    // dispatch. The raw listing is only a compatibility path for older hosts
    // that cannot expose the concrete tool instance.
    //
    // 日本語
    // 具体的なツールレジストリがある場合は、生のエージェントレジストリには決して
    // フォールバックしない。そうすると、この Agent ツールでは実際に起動（dispatch）
    // できない type をモデルに宣伝してしまう可能性があるため。生の一覧は、具体的な
    // ツールインスタンスを公開できない古いホスト向けの互換経路としてのみ使う。
    // 【補足】`?.` はオプショナルチェーン（null/undefined なら以降を評価せず undefined）、
    // `??` は左辺が null/undefined のときだけ右辺を使う演算子（Java の Optional.orElse に近い）。
    return (
      agentTool?.getAvailableAgentListing(externalContext?.effectiveModel) ?? []
    );
  }

  return registry.getAgentListing(externalContext?.effectiveModel);
}

// 【補足】ポリシー適用済み一覧から名前だけを取り出す薄いラッパー。
// プランモードの通知文（plan-generators.ts）で「使えるサブエージェント名」を列挙するのに使う。
// 一覧が undefined の場合はそのまま undefined を返す（`?.map` のため）。
export function getAvailableAgentTypeNames(
  externalContext?: AttachmentExternalContext,
): string[] | undefined {
  return getPolicyFilteredAgentListing(externalContext)?.map(
    ({ name }) => name,
  );
}

/**
 * Only names present in the agent registry are matched, so file paths
 * like `@src/index.ts` are never captured.
 *
 * 日本語
 * エージェントレジストリに存在する名前だけをマッチさせるため、`@src/index.ts` の
 * ようなファイルパスが誤って拾われることはない。
 *
 * 【補足】入力中の `@名前` を検出して agent_mention 添付を作る。
 * get-attachments.ts の Layer 1 で呼ばれ、結果の名前集合は processAtMentionedFiles() に
 * 渡されて「同名ファイルとしては扱わない」除外に使われる。重複メンションは Set で 1 件にまとめる。
 */
export function processAgentMentions(
  input: string,
  externalContext?: AttachmentExternalContext,
): AgentMentionAttachment[] {
  if (!input.includes('@')) return [];

  const listing = getPolicyFilteredAgentListing(externalContext);
  if (!listing) return [];
  const agentNames = new Set(listing.map((a) => a.name));
  if (agentNames.size === 0) return [];

  const seen = new Set<string>();
  let match: RegExpExecArray | null;
  // 【補足】モジュール共有の `g` 付き正規表現は lastIndex を状態として持つため、
  // 呼び出しごとに新しい RegExp を作ってから exec() ループする（前回の状態を引き継がない）。
  const re = new RegExp(
    AGENT_MENTION_PATTERN.source,
    AGENT_MENTION_PATTERN.flags,
  );
  while ((match = re.exec(input)) !== null) {
    if (agentNames.has(match[2])) seen.add(match[2]);
  }

  if (seen.size === 0) return [];

  runLogger.log(
    `[AgentMention] Found ${seen.size} agent mention(s): ${[...seen].join(', ')}`,
  );

  return [...seen].map(
    (name) =>
      new AgentMentionAttachment({
        type: 'agent_mention' as const,
        agentType: name,
      }),
  );
}

// 【補足】エージェント一覧の差分添付を生成する（get-attachments.ts の Layer 2 から毎ターン呼ばれる）。
// 処理の流れ:
//   1. 現在の一覧（名前 → 説明）を取得する。
//   2. 告知済みのエージェントの説明が変わっていたら descriptionChanged=true とし、
//      一覧全体を「初回扱い（isInitial）」で再告知する（部分差分では説明の更新を表現できないため）。
//   3. そうでなければ、告知済み集合 ctx.announcedAgentTypes と比べて追加・削除を求める。
//   4. 差分がなければ説明マップだけ更新して [] を返す。
//   5. 差分があれば ctx の状態を更新し、agent_listing_delta 添付を 1 件返す。
// ctx はセッション単位の可変状態であり、この関数は副作用として ctx を書き換える点に注意。
export function getAgentListingDeltaAttachments(
  ctx: AttachmentToolUseContext,
  externalContext?: AttachmentExternalContext,
): AgentListingDeltaAttachment[] {
  const listing = getPolicyFilteredAgentListing(externalContext);
  if (!listing) return [];

  const currentNames = new Set(listing.map((a) => a.name));
  const descriptionByName = new Map(
    listing.map((a) => [a.name, a.description]),
  );

  // 【補足】`a ?? (a = new Map())` は「未初期化なら初期化して代入し、その値を使う」遅延初期化の慣用句。
  const announced = ctx.announcedAgentTypes;
  const announcedDescriptions =
    ctx.announcedAgentDescriptions ??
    (ctx.announcedAgentDescriptions = new Map());
  let descriptionChanged = false;
  for (const [name, description] of descriptionByName) {
    const previousDescription = announcedDescriptions.get(name);
    if (
      announced.has(name) &&
      previousDescription !== undefined &&
      previousDescription !== description
    ) {
      descriptionChanged = true;
      break;
    }
  }
  const isInitial = announced.size === 0 || descriptionChanged;

  const addedTypes: string[] = descriptionChanged ? [...currentNames] : [];
  if (!descriptionChanged) {
    for (const name of currentNames) {
      if (!announced.has(name)) addedTypes.push(name);
    }
  }
  const removedTypes: string[] = [];
  if (!descriptionChanged) {
    for (const name of announced) {
      if (!currentNames.has(name)) removedTypes.push(name);
    }
  }

  if (addedTypes.length === 0 && removedTypes.length === 0) {
    for (const [name, description] of descriptionByName) {
      announcedDescriptions.set(name, description);
    }
    return [];
  }

  addedTypes.sort();
  removedTypes.sort();

  if (descriptionChanged) {
    announced.clear();
    announcedDescriptions.clear();
  }
  for (const name of addedTypes) announced.add(name);
  for (const name of removedTypes) {
    announced.delete(name);
    announcedDescriptions.delete(name);
  }
  for (const [name, description] of descriptionByName) {
    announcedDescriptions.set(name, description);
  }

  const addedLines = addedTypes.map(
    (name) => `- ${name}: ${descriptionByName.get(name) ?? ''}`,
  );

  runLogger.log(
    `[AgentListingDelta] isInitial=${isInitial}, added=[${addedTypes.join(', ')}], removed=[${removedTypes.join(', ')}]`,
  );

  return [
    new AgentListingDeltaAttachment({
      type: 'agent_listing_delta' as const,
      addedTypes,
      addedLines,
      removedTypes,
      isInitial,
      // 【補足】並列実行に関する注意書きは、一覧全体を告知するときだけ付ける。
      showConcurrencyNote: isInitial && addedTypes.length > 0,
    }),
  ];
}

/**
 * Reset the agent listing delta tracking state.
 *
 * Should be called after compaction so the next turn re-announces the full
 * list as isInitial=true.
 *
 * 日本語
 * エージェント一覧の差分追跡状態をリセットする。
 *
 * 圧縮（compaction）の後に呼ぶこと。そうすると次のターンで一覧全体が
 * isInitial=true として再告知される。
 * 【補足】圧縮で過去の告知メッセージが要約に置き換わり、モデルが一覧を
 * 失う可能性があるため。呼び出し元は compression-v2/post-compact-finalize.ts。
 */
export function resetAgentListingDeltaState(
  ctx: AttachmentToolUseContext,
): void {
  runLogger.log(
    `[AgentListingDelta] Reset — clearing ${ctx.announcedAgentTypes.size} announced agent types (post-compaction).`,
  );
  ctx.announcedAgentTypes.clear();
  ctx.announcedAgentDescriptions?.clear();
}
