/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionConditionField } from './conditions.js';
// 【補足】このファイルの役割: ポリシー条件 DSL（./conditions.ts）の `session.*` 名前空間
// （コンテキストウィンドウ長、直近のプロンプトトークン数、予約出力トークン、空きコンテキスト）の
// スナップショットを作る。呼び出し元: ../index.ts（メディア送信時に固定ポリシーを実行する前）。
// 取得できない値は「0」ではなく「欠落」として残し、条件評価で unavailable になるようにする。

/**
 * Structural view over Config used to snapshot the `session.*` condition
 * namespace. Every member is optional so partial/stub configs (tests,
 * embedders that skip initialization) simply yield fewer fields — which
 * the condition evaluator reads as `unavailable`, never as zero.
 *
 * 日本語
 * `session.*` 条件名前空間のスナップショットを取るための Config の構造的なビュー。すべての
 * メンバーは省略可能なので、部分的な/スタブの設定（テスト、初期化を省く組み込み利用者）は
 * 単に得られるフィールドが少なくなるだけ — 条件評価器はそれを 0 ではなく `unavailable` と読む。
 * 【補足】TypeScript の構造的型付け（structural typing）: Config クラスを直接 import せず、
 * 必要なメソッドだけを持つ形を宣言している。Config はこの形を満たすのでそのまま渡せる。
 */
export interface SessionConditionConfigView {
  getContentGeneratorConfig?: () => { contextWindowSize?: number } | undefined;
  /** May throw (GeminiClient.getChat throws before initialization). */
  /** 日本語: 例外を投げることがある（GeminiClient.getChat は初期化前に例外を投げる）。 */
  getGeminiClient?: () =>
    | { getChat?: () => { getLastPromptTokenCount(): number } }
    | undefined;
}

/**
 * Snapshot the `session.*` condition namespace (policy design §8.3)
 * BEFORE fixed-policy execution. The snapshot is taken once per media
 * delivery and stays constant across every pass of that delivery
 * (preprocessing and transport-guard alike).
 *
 * - `contextWindowTokens`: the active model's context window, read from
 *   `contentGeneratorConfig.contextWindowSize` — the post-initialization
 *   authority for the resolved window size.
 * - `promptTokenCount`: the CURRENT chat's last reported prompt token
 *   count (`GeminiChat.getLastPromptTokenCount()`), per-chat by design —
 *   a subagent's media must be judged against the subagent's own context,
 *   never a global UI telemetry counter.
 * - `reservedOutputTokens`: `omni.processing.limits.reservedOutputTokens`.
 * - `availableContextTokens`:
 *   `max(0, contextWindowTokens − promptTokenCount − reservedOutputTokens)`,
 *   computed only when both inputs are known — a partial subtraction must
 *   surface as `unavailable`, never as a permissive large number.
 *
 * 日本語
 * 固定ポリシーの実行「前に」、`session.*` 条件名前空間（ポリシー設計 §8.3）のスナップショットを取る。
 * スナップショットはメディア送信 1 回につき 1 度だけ取られ、その送信のすべてのパス
 * （前処理でも転送ガードでも）で一定のままとなる。
 *
 * - `contextWindowTokens`: 有効なモデルのコンテキストウィンドウ。
 *   `contentGeneratorConfig.contextWindowSize` から読む — 初期化後に確定したウィンドウサイズの正。
 * - `promptTokenCount`: 「現在の」チャットが最後に報告したプロンプトトークン数
 *   （`GeminiChat.getLastPromptTokenCount()`）。設計上チャットごと — サブエージェントのメディアは
 *   サブエージェント自身のコンテキストに対して判断すべきで、UI 全体のテレメトリカウンターではない。
 * - `reservedOutputTokens`: `omni.processing.limits.reservedOutputTokens`。
 * - `availableContextTokens`:
 *   `max(0, contextWindowTokens − promptTokenCount − reservedOutputTokens)`。両方の入力が
 *   分かっているときだけ計算する — 部分的な引き算は寛容な大きい数ではなく `unavailable` として
 *   表に出さなければならない。
 */
export function buildSessionConditionNamespace(
  config: SessionConditionConfigView,
  reservedOutputTokens: number,
): Partial<Record<SessionConditionField, number>> {
  const session: Partial<Record<SessionConditionField, number>> = {
    reservedOutputTokens,
  };

  const windowSize = config.getContentGeneratorConfig?.()?.contextWindowSize;
  const contextWindowTokens =
    typeof windowSize === 'number' &&
    Number.isFinite(windowSize) &&
    windowSize > 0
      ? windowSize
      : undefined;
  if (contextWindowTokens !== undefined) {
    session.contextWindowTokens = contextWindowTokens;
  }

  let promptTokenCount: number | undefined;
  try {
    const count = config
      .getGeminiClient?.()
      ?.getChat?.()
      ?.getLastPromptTokenCount();
    // 0 is legitimate (nothing sent yet on this chat); negative or
    // non-finite values are stub garbage and read as absent.
    // 日本語: 0 は正当（このチャットでまだ何も送っていない）。負や有限でない値はスタブのゴミで、
    // 存在しないものとして読む。
    if (typeof count === 'number' && Number.isFinite(count) && count >= 0) {
      promptTokenCount = count;
    }
  } catch {
    // Chat not initialized: the field stays absent (→ unavailable).
    // 日本語: チャット未初期化: フィールドは存在しないまま（→ unavailable）。
  }
  if (promptTokenCount !== undefined) {
    session.promptTokenCount = promptTokenCount;
  }

  if (contextWindowTokens !== undefined && promptTokenCount !== undefined) {
    session.availableContextTokens = Math.max(
      0,
      contextWindowTokens - promptTokenCount - reservedOutputTokens,
    );
  }
  return session;
}
