/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Stateless, tool-free generation for the daemon request-scoped SSE endpoint.
 * It deliberately bypasses LlmChat so neither history nor recording is
 * read or mutated.
 *
 * 日本語
 * デーモンのリクエスト単位 SSE（Server-Sent Events）エンドポイント向けの、状態を持たず
 * ツールも使わない生成処理。LlmChat を意図的に経由しないので、会話履歴や記録（recording）を
 * 読むことも変更することもない。
 * 【補足】このファイルの役割: 上記の単発テキスト生成 executeGeneration() と、生成ストリームで
 * 送るイベント型（started / thinking / delta / reset）を定義する。
 * 主な呼び出し元: packages/cli/src/acp-integration/acpAgent.ts の生成リクエスト処理（2 箇所）。
 * /btw 用の生成は btw-generation.ts が同じイベント型を使って実装している。
 * GENERATION_MAX_PROMPT_BYTES は packages/cli/src/serve/routes/session.ts と
 * packages/cli/src/serve/workspace-generation.ts の HTTP 入力検証でも使われる。
 */
import { getResponseText, type Config } from '@qwen-code/qwen-code-core';
import type { GenerateContentResponseUsageMetadata } from '@google/genai';

// 【補足】プロンプトの最大サイズ（UTF-8 で 32 KiB）と生成全体のタイムアウト（60 秒）。
export const GENERATION_MAX_PROMPT_BYTES = 32 * 1024;
export const GENERATION_TIMEOUT_MS = 60_000;

// 【補足】以下のイベント型は `type` プロパティで種類を判別する「判別可能なユニオン型
// （discriminated union）」の構成要素。Java ならサブクラス＋instanceof で表すところを、
// TypeScript では `event.type === 'delta'` の比較だけで型が絞り込まれる。
// modelSource: 'fast' は高速モデル（設定の fastModel）、'main' はメインモデルで生成したことを表す。
export interface GenerationStartedEvent {
  type: 'started';
  model: string;
  modelSource: 'fast' | 'main';
}

export interface GenerationDeltaEvent {
  type: 'delta';
  seq: number;
  text: string;
}

export interface GenerationThinkingEvent {
  type: 'thinking';
}

/** A retry restarted the answer; text from earlier deltas is void. （リトライにより回答が最初からやり直された。それ以前の delta のテキストは無効。） */
export interface GenerationResetEvent {
  type: 'reset';
}

export type GenerationEvent =
  | GenerationStartedEvent
  | GenerationThinkingEvent
  | GenerationDeltaEvent
  | GenerationResetEvent;

// 【補足】生成完了時の戻り値。トークン数は API が使用量（usageMetadata）を返した場合のみ含まれる。
export interface GenerationResult {
  model: string;
  modelSource: 'fast' | 'main';
  inputTokens?: number;
  outputTokens?: number;
}

// 【補足】1 回限りのテキスト生成を行い、結果を emit でストリーミング送信する。手順:
// 1. 高速モデル（fastModel）が設定されていればそれを優先して解決する。解決に失敗したら
//    メインモデルに切り替える。failClosed: true は「別モデル用ジェネレーターを作れなければ
//    黙ってメインにフォールバックせず例外にする」指定。【推測】'started' で報告する model / modelSource を
//    実際に使うモデルと一致させるため。
// 2. 'started' を送り、ツール無し・思考（thinking）無効・temperature 0.2 でストリーム生成を開始する。
// 3. チャンクごとに、思考パートが初めて現れたら 'thinking' を 1 回だけ送り、テキストは 'delta' で送る。
// 4. 最後に受け取った usageMetadata からトークン数を取り出して返す。
// 中断は signal（AbortSignal）を abortSignal としてリクエストに渡すことで行われる。
export async function executeGeneration(
  config: Config,
  requestId: string,
  prompt: string,
  signal: AbortSignal,
  emit: (event: GenerationEvent) => Promise<void>,
): Promise<GenerationResult> {
  const fastModel = config.getFastModel();
  const mainModel = config.getModel();
  const client = config.getBaseLlmClient();
  let modelSource: 'fast' | 'main' = fastModel ? 'fast' : 'main';
  let resolved;
  if (fastModel) {
    try {
      resolved = await client.resolveForModel(fastModel, { failClosed: true });
    } catch {
      modelSource = 'main';
    }
  }
  // 【補足】`??=` は左辺が null/undefined のときだけ代入する演算子（高速モデルを使わない/失敗した場合）。
  resolved ??= await client.resolveForModel(mainModel, { failClosed: true });
  const { contentGenerator, model } = resolved;

  await emit({ type: 'started', model, modelSource });

  const stream = await contentGenerator.generateContentStream(
    {
      model,
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      config: {
        abortSignal: signal,
        tools: [],
        thinkingConfig: { thinkingBudget: 0, includeThoughts: false },
        temperature: 0.2,
      },
    },
    `generation:${requestId}`,
  );

  let seq = 0;
  let thinkingEmitted = false;
  let usage: GenerateContentResponseUsageMetadata | undefined;
  for await (const chunk of stream) {
    if (
      !thinkingEmitted &&
      chunk.candidates?.some((candidate) =>
        candidate.content?.parts?.some((part) => part.thought === true),
      )
    ) {
      thinkingEmitted = true;
      await emit({ type: 'thinking' });
    }
    const text = getResponseText(chunk) ?? '';
    if (text) {
      await emit({ type: 'delta', seq: seq++, text });
    }
    if (chunk.usageMetadata) usage = chunk.usageMetadata;
  }

  return {
    model,
    modelSource,
    ...(usage?.promptTokenCount !== undefined
      ? { inputTokens: usage.promptTokenCount }
      : {}),
    ...(usage?.candidatesTokenCount !== undefined
      ? { outputTokens: usage.candidatesTokenCount }
      : {}),
  };
}
