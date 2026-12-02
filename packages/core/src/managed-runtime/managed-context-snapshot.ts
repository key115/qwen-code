/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import type { LlmPreparedRequest } from '../core/llm-chat.js';
import { getStartupContextLength } from '../core/environmentContext.js';
import { AUTO_MEMORY_SNAPSHOT_METADATA } from '../memory/request-context.js';
import { computeThresholds } from '../services/chatCompressionService.js';
import {
  estimateContentTokens,
  estimateContextTextTokens,
} from '../services/tokenEstimation.js';
import {
  boundManagedCommittedContext,
  boundedModelName,
  type ManagedCommittedContext,
  type ManagedContextCategory,
} from './managed-model-statistics.js';

// 【補足】このファイルの役割: LLM へ送る直前のリクエスト（LlmPreparedRequest）を解析し、
// コンテキストウィンドウ（context window）の使用量をカテゴリ別（システムプロンプト、組み込みツール、
// MCP ツール、指示ファイル、メモリファイル、スキル、起動時コンテキスト、会話メッセージ）に
// 推定トークン数で内訳化した「コミット済みコンテキスト」スナップショットを作る。
// 主な呼び出し元: packages/cli/src/serve/hosted-harness-model.ts（診断機能が有効なときのみ、
// prepare コールバック内で呼ぶ）。結果は managed-model-statistics.ts の
// boundManagedCommittedContext() でサイズ制限され、モデル統計（診断表示）に使われる。

/** The caller supplies origins from its own injection path, never prompt text tags. （origins は呼び出し側が自身の注入経路から渡すもので、プロンプト本文中のタグから推測したものではない） */
// 【補足】引数:
// - prepared: プロバイダーへ送る直前の完成済みリクエスト（モデル名・systemInstruction・tools・contents）
// - turnId: このターンの ID（CLI 側では promptId）
// - contextWindowSize: モデルのコンテキスト長。正の安全な整数でなければ null 扱い（閾値計算をしない）
// - autoCompactThreshold: 自動圧縮（auto compaction）の閾値設定。computeThresholds() に渡す
// - mcpToolNames: MCP サーバー由来のツール名集合。ツール宣言を mcpTools / builtinTools に振り分けるために使う
// - origins: システムプロンプトに埋め込まれた既知のテキスト片（AGENTS.md 等）とそのカテゴリ
// 戻り値: attemptId を除いたスナップショット（attemptId は呼び出し側が試行確定時に付与する【推測】）。
// TypeScript の Omit<T, K> は「型 T からプロパティ K を除いた型」を作るユーティリティ型。
export function captureManagedContext(input: {
  prepared: LlmPreparedRequest;
  turnId: string;
  contextWindowSize?: number;
  autoCompactThreshold?: number;
  mcpToolNames: ReadonlySet<string>;
  origins: ReadonlyArray<{
    category: 'instructionFiles' | 'memoryFiles' | 'skills' | 'startupContext';
    name: string;
    text: string | undefined;
  }>;
}): Omit<ManagedCommittedContext, 'attemptId'> {
  const { prepared } = input;
  // 【補足】不正値（NaN、小数、0 以下、undefined）は null にして「不明」を明示する。
  const contextWindowSize =
    typeof input.contextWindowSize === 'number' &&
    Number.isSafeInteger(input.contextWindowSize) &&
    input.contextWindowSize > 0
      ? input.contextWindowSize
      : null;
  const result: ManagedCommittedContext = {
    version: 1,
    attemptId: 'pending',
    turnId: input.turnId,
    model: prepared.request.model,
    providerPin: prepared.providerPin,
    observedAt: Date.now(),
    inputTokens: null,
    cachedTokens: null,
    contextWindowSize,
    breakdown: {
      systemPrompt: 0,
      builtinTools: 0,
      mcpTools: 0,
      instructionFiles: 0,
      memoryFiles: 0,
      skills: 0,
      startupContext: 0,
      messages: 0,
    },
    thresholds: null,
    details: [],
    attributionComplete: true,
    detailsTruncated: false,
  };
  // 【補足】カテゴリ別合計に加算しつつ、内訳明細（details）を最大 32 件まで記録するヘルパー。
  // 上限を超えた分は合計には反映されるが明細は残らず、detailsTruncated=true で切り捨てを示す。
  const detail = (
    category: ManagedContextCategory,
    name: string,
    tokens: number,
  ) => {
    result.breakdown[category] += tokens;
    if (!tokens) return;
    if (result.details.length < 32)
      result.details.push({ category, name: boundedModelName(name), tokens });
    else result.detailsTruncated = true;
  };
  const instruction = prepared.request.config.systemInstruction;
  // 【補足】systemInstruction は string / Content / Part / それらの配列と多様な形を取りうるため、
  // 再帰的にテキストだけを取り出す。解釈できないオブジェクト（画像 Part など）があれば
  // attributionComplete=false にして「内訳が完全ではない」ことを示す。
  const systemTexts = (value: unknown): string[] => {
    if (typeof value === 'string') return [value];
    if (Array.isArray(value)) return value.flatMap(systemTexts);
    if (value && typeof value === 'object') {
      if ('parts' in value) return systemTexts(value.parts);
      if ('text' in value && typeof value.text === 'string')
        return [value.text];
      result.attributionComplete = false;
    }
    return [];
  };
  const texts = systemTexts(instruction);
  result.breakdown.systemPrompt = texts.reduce(
    (total, text) => total + estimateContextTextTokens(text),
    0,
  );
  // 【補足】origins の帰属処理:
  // 1. 各 origin のテキストがシステムプロンプトのどの断片に含まれるかを探す。
  // 2. 既に別 origin に割り当てた範囲と重なる場合は二重計上を避けて帰属をあきらめる
  //    （attributionComplete=false）。
  // 3. 重ならなければ、その分のトークンを systemPrompt から差し引き、origin のカテゴリへ付け替える。
  // occupied は「システムプロンプト断片 → 使用済み [開始, 終了) 範囲の配列」。
  const occupied = new Map<string, Array<[number, number]>>();
  for (const origin of input.origins) {
    const text = origin.text?.trim();
    if (!text) continue;
    const containing = texts.find((part) => part.includes(text));
    if (containing === undefined) continue;
    const start = containing.indexOf(text);
    const end = start + text.length;
    const spans = occupied.get(containing) ?? [];
    if (spans.some(([left, right]) => start < right && end > left)) {
      result.attributionComplete = false;
      continue;
    }
    spans.push([start, end]);
    occupied.set(containing, spans);
    const tokens = estimateContextTextTokens(text);
    result.breakdown.systemPrompt = Math.max(
      0,
      result.breakdown.systemPrompt - tokens,
    );
    detail(origin.category, origin.name, tokens);
  }
  // 【補足】ツール定義（Tool Calling 用の functionDeclarations）を JSON 化してトークンを推定する。
  // 'skill' ツールは skills、MCP 由来名は mcpTools、それ以外は builtinTools に分類。
  // functionDeclarations を持たないツール（Google 検索などのプロバイダー組み込み）は推定できない。
  for (const tool of prepared.request.config.tools ?? []) {
    if (
      typeof tool !== 'object' ||
      !tool ||
      !('functionDeclarations' in tool)
    ) {
      result.attributionComplete = false;
      continue;
    }
    for (const declaration of tool.functionDeclarations ?? []) {
      const name = declaration.name ?? 'unnamed';
      const category =
        name === 'skill'
          ? 'skills'
          : input.mcpToolNames.has(name)
            ? 'mcpTools'
            : 'builtinTools';
      detail(
        category,
        name,
        estimateContextTextTokens(JSON.stringify(declaration)),
      );
    }
  }
  // 【補足】会話履歴（contents）を Part 単位で分類する:
  // - 自動メモリのスナップショット印が付いた Part → memoryFiles
  // - 'skill' ツール呼び出しへの応答（同じ呼び出し ID を先に見たもの）→ skills
  // - 先頭の起動時コンテキスト部分（環境情報など）→ startupContext
  // - それ以外 → messages
  // skillCalls には functionCall の ID を記録し、後続の functionResponse と突き合わせる。
  const startupLength = getStartupContextLength(prepared.request.contents);
  const skillCalls = new Set<string>();
  for (const [index, content] of prepared.request.contents.entries()) {
    for (const part of content.parts ?? []) {
      if (part.functionCall?.name === 'skill' && part.functionCall.id)
        skillCalls.add(part.functionCall.id);
      const category: ManagedContextCategory =
        part.partMetadata?.[AUTO_MEMORY_SNAPSHOT_METADATA] === true
          ? 'memoryFiles'
          : part.functionResponse?.name === 'skill' &&
              part.functionResponse.id &&
              skillCalls.has(part.functionResponse.id)
            ? 'skills'
            : index < startupLength
              ? 'startupContext'
              : 'messages';
      const tokens = estimateContentTokens([
        { role: content.role, parts: [part] } satisfies Content,
      ]);
      result.breakdown[category] += tokens;
    }
  }
  // 【補足】警告・自動圧縮・ハード上限の閾値を、コンテキスト長に対する比率（0〜1）で保存する。
  if (contextWindowSize !== null) {
    const { warn, auto, hard } = computeThresholds(
      contextWindowSize,
      input.autoCompactThreshold,
    );
    result.thresholds = {
      warn: warn / contextWindowSize,
      auto: auto / contextWindowSize,
      hard: hard / contextWindowSize,
    };
  }
  // 【補足】サイズ上限内に整形した後、分割代入（destructuring）の残余構文 `...snapshot` で
  // 仮の attemptId（'pending'）を取り除いて返す。`_` は未使用変数の慣習名。
  const { attemptId: _, ...snapshot } = boundManagedCommittedContext(result);
  return snapshot;
}
