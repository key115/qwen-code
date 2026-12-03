/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /btw コマンドの「サイド質問」を実行する。メインエージェントの作業を
// 止めずに、同じ会話コンテキストを使ってモデルに 1 回だけ質問し、テキスト回答を返す。
// 呼び出し元: harness/cli/src/thread-manager/thread-session/handlers/metaHandlers.ts の runSideQuestion() 呼び出し。
// 【補足】ポイントはプロンプトキャッシュ（prompt cache）の再利用: 親の要求と「先頭部分が完全一致」する
// 要求（同じモデル・システムプロンプト・履歴・ツールスキーマ）を送ると、プロバイダー側のキャッシュが
// 効いて安く速く応答できる。そのためツールは使わせないのにツールスキーマは親と同じものを送る。
import type { Config } from '../config/config.js';

/**
 * Side question execution — lightweight, transient fork for /btw.
 *
 * Runs a single-turn query() that replays the parent's cache-safe request
 * snapshot (model, system prompt, projected history, and tool schemas), but
 * produces no durable artifacts (no transcript or compression).
 * Without a snapshot, its own selection still applies the session model policy.
 *
 * Tool execution is denied via the executionDisabled flag, while schemas come from
 * wrapWithParentToolSchemas() — the model sees the parent's exact
 * tool definitions for cache-identical API prefixes, but any
 * tool_use attempts are rejected.
 *
 * 日本語
 * サイド質問の実行 — /btw 用の軽量で一時的な fork。
 * 親のキャッシュ安全な要求スナップショット（モデル、システムプロンプト、投影済み履歴、ツールスキーマ）を
 * 再生する 1 ターンだけの query() を実行するが、永続的な成果物（トランスクリプトや圧縮）は何も作らない。
 * スナップショットが無い場合も、自前のモデル選択でセッションのモデルポリシーが適用される。
 * ツール実行は executionDisabled フラグで拒否し、スキーマは wrapWithParentToolSchemas() から得る。
 * モデルにはキャッシュ一致のため親と全く同じツール定義が見えるが、tool_use を試みても拒否される。
 */

import { randomUUID } from 'node:crypto';
import { query } from './agent-loop.js';
import { collectQueryResults } from './query-result-collector.js';
import { wrapWithParentToolSchemas } from '../agents/fork-subagent.js';
import type { Message } from '../protocol/transcript/message.js';
import type { NonNullableUsage } from '../protocol/schemas/common.js';
import type { QueryEvent } from './query-event.js';
import type { ModelStreamTool } from '../provider/modelStreamRequest.js';
import type { CacheSafeQuerySnapshot } from './cache-safe-query-snapshot.js';
import {
  createAssistantMessage,
  createUserMessage,
} from '../protocol/transcript/conversions.js';
import { cloneUsage } from '../protocol/provider/empty-usage.js';
import { normalizeMessagesForAPI } from '../protocol/provider/request-converter.js';
import type { SystemPrompt } from '../prompts/types.js';
import { completeForkContextMessages } from '../utils/forkContextUtils.js';
import { getCustomContextFromContext } from '../utils/sessionIdContext.js';

// ---------------------------------------------------------------------------
// Types
// （型の定義）
// ---------------------------------------------------------------------------

export interface SideQuestionParams {
  config: Config;
  /** The user's side question text. （ユーザーのサイド質問のテキスト） */
  question: string;
  /**
   * Parent request fields captured as one cache-safe unit. When present these
   * take precedence over the compatibility fields below so a side question
   * cannot mix a rendered prompt or tool list from a different parent request.
   *
   * 日本語
   * 1 つのキャッシュ安全な単位として取得した親要求のフィールド群。指定時は下の互換用フィールドより
   * 優先され、別の親要求から描画されたプロンプトやツール一覧が混ざらないようにする。
   */
  cacheSafeQuerySnapshot?: CacheSafeQuerySnapshot;
  /** Parent's exact system prompt content (for cache-identical prefix). （親の正確なシステムプロンプト内容（キャッシュ一致のプレフィックス用）） */
  systemPrompt?: SystemPrompt;
  /** Parent's exact tool schemas (for cache-identical prefix). （親の正確なツールスキーマ（キャッシュ一致のプレフィックス用）） */
  parentToolSchemas?: readonly ModelStreamTool[];
  /** Root session ID for request continuity. （要求の継続性のためのルートセッション ID） */
  sessionId: string;
  /** Parent conversation history (runtime Message[]). （親の会話履歴（実行時の Message[]）） */
  messages?: readonly Message[];
  /** Previous side-question exchanges appended after the main conversation. （メイン会話の後ろに付け足す、過去のサイド質問のやり取り） */
  history?: readonly SideQuestionHistoryEntry[];
  /** Abort signal for cancellation. （キャンセル用の中断シグナル） */
  signal?: AbortSignal;
  /** Optional callback invoked for each QueryEvent (for streaming UI). （各 QueryEvent ごとに呼ばれる任意コールバック（ストリーミング表示用）） */
  onEvent?: (event: QueryEvent) => void;
  /** Opaque per-turn identity supplied by the request that asked the question. （質問を出した要求から渡される、ターン単位の不透明な識別情報） */
  customContext?: Readonly<Record<string, string>>;
}

export interface SideQuestionResult {
  /** The assistant's text response. （アシスタントのテキスト回答） */
  textContent: string;
  /** Token usage for the side question call. （サイド質問呼び出しのトークン使用量） */
  totalUsage: NonNullableUsage;
  /** True when the response was generated locally after a model failure. （モデル失敗後にローカルで生成した回答なら true） */
  synthetic: boolean;
}

// 【補足】過去のサイド質問 1 件分（質問・回答・フォールバック時の注意書き）。
export interface SideQuestionHistoryEntry {
  question: string;
  response: string;
  fallback_notice?: string;
}

const SIDE_QUESTION_FAILURE_RESPONSE =
  'The side question could not be answered because the model request failed.';

// 【補足】質問の前に付けるシステムリマインダー。要旨: 「あなたは 1 つの質問に答えるための別の軽量
// エージェントで、メインエージェントは中断されていない。ツールは一切使えず、追加ターンも無い。
// 会話の文脈から分かることだけで直接答え、『確認します』のような行動の約束はしないこと」。
// 【補足】モデルが「作業を中断された」と誤解したり、使えないツールを呼ぼうとしたりするのを防ぐため。
export const SIDE_QUESTION_SYSTEM_REMINDER = `<system-reminder>This is a side question from the user. You must answer this question directly in a single response.

IMPORTANT CONTEXT:
- You are a separate, lightweight agent spawned to answer this one question
- The main agent is NOT interrupted - it continues working independently in the background
- You share the conversation context but are a completely separate instance
- Do NOT reference being interrupted or what you were "previously doing" - that framing is incorrect

CRITICAL CONSTRAINTS:
- You have NO tools available - you cannot read files, run commands, search, or take any actions
- This is a one-off response - there will be no follow-up turns
- You can ONLY provide information based on what you already know from the conversation context
- NEVER say things like "Let me try...", "I'll now...", "Let me check...", or promise to take any action
- If you don't know the answer, say so - do not offer to look it up or investigate

Simply answer the question with the information you have.</system-reminder>`;

// ---------------------------------------------------------------------------
// runSideQuestion
// （runSideQuestion の本体）
// ---------------------------------------------------------------------------

/**
 * Runs a transient side question against the LLM.
 *
 * Architecture:
 * - Replays `CacheSafeQuerySnapshot` through `preProjectedMessages` when one is
 *   available; compatibility callers without a snapshot still use `messages[]`
 * - `wrapWithParentToolSchemas()` advertises parent tool schemas without
 *   enabling the parent schema advertisement only
 * - maxTurns = 1: single generation, no tool loop
 * - Reuses the snapshot's resolved model, reasoning, generation, and context
 *   settings as one unit; without a snapshot, select reads the session model
 *   and preferences, then applies the utility SDK policy
 * - No compressionPipeline or hookCoordinator
 *
 * 日本語
 * 一時的なサイド質問を LLM に対して実行する。
 * 構成:
 * - スナップショットがあれば `CacheSafeQuerySnapshot` を `preProjectedMessages` 経由で再生する。
 *   スナップショットの無い互換呼び出しでは `messages[]` を使う。
 * - `wrapWithParentToolSchemas()` で親のツールスキーマを提示する（提示のみで実行は有効にしない）。
 * - maxTurns = 1: 生成は 1 回だけで、ツールループは無い。
 * - スナップショットで解決済みのモデル・推論・生成・コンテキスト設定を 1 単位として再利用する。
 *   スナップショットが無ければ、選択処理がセッションのモデルと設定を読み、ユーティリティ用 SDK ポリシーを適用する。
 * - compressionPipeline も hookCoordinator も使わない。
 * 【補足】処理の流れ:
 *   1. 履歴用モデル名・システムプロンプト・ツールスキーマを、スナップショット優先で決める。
 *   2. 質問文の前にリマインダーを付ける。
 *   3. 親のツールスキーマだけを持つレジストリを作る。
 *   4. query() を maxTurns=1, toolChoice='none', executionDisabled, skipCacheWrite で実行し、結果を集める。
 *   5. 中断なら例外を投げ、失敗ならエラー文言を合成して返す。
 */
export async function runSideQuestion(
  params: SideQuestionParams,
): Promise<SideQuestionResult> {
  const {
    question,
    cacheSafeQuerySnapshot,
    systemPrompt,
    parentToolSchemas,
    sessionId,
    messages,
    history,
    signal,
    onEvent,
    customContext,
  } = params;

  // 历史没有保存原模型；补入当前会话模型名，不为历史标记提前选模。
  // 履歴には元のモデル名が保存されていないので、現在のセッションのモデル名を補う
  // （履歴に印を付けるためだけに事前のモデル選択はしない）。
  const historyModel =
    cacheSafeQuerySnapshot?.model ?? params.config.getModel();
  const effectiveSystemPrompt =
    cacheSafeQuerySnapshot?.systemPrompt ?? systemPrompt;
  const effectiveToolSchemas =
    cacheSafeQuerySnapshot?.toolSchemas ?? parentToolSchemas;

  // Wrap the question with constraints — no tools, answer from context only
  // 質問を制約（ツール無し、文脈からのみ回答）で包む。
  const wrappedPrompt = `${SIDE_QUESTION_SYSTEM_REMINDER}

${question}`;

  // Build a cache-aligned schema registry:
  // - Advertises parent's exact tool schemas for byte-identical API prefix
  // - `executionDisabled` rejects any tool call the model still emits
  // キャッシュ位置を揃えたスキーマ用レジストリを作る:
  // - API プレフィックスをバイト単位で一致させるため、親と全く同じツールスキーマを提示する
  // - それでもモデルがツール呼び出しを出した場合は `executionDisabled` で拒否する
  const toolRegistry = wrapWithParentToolSchemas(
    effectiveToolSchemas,
    params.config,
  );

  const workdirs = params.config.getWorkspaceContext().getDirectories();
  const parentSelection = cacheSafeQuerySnapshot?.modelResolution;
  // 【補足】スナップショットがある場合の履歴: fork 用コンテキストメッセージ（親の投影済み履歴）+
  // 過去のサイド質問のやり取りを API 形式に変換したもの。これを preProjectedMessages として渡す。
  const snapshotContext = cacheSafeQuerySnapshot
    ? [
        ...completeForkContextMessages(
          cacheSafeQuerySnapshot.forkContextMessages,
        ),
        ...normalizeMessagesForAPI(
          appendSideQuestionHistory(undefined, history, historyModel),
        ),
      ]
    : undefined;
  const generator = query({
    turnHookFactories: params.config.turnHookFactories,
    config: params.config,
    eventBus: params.config.queryEventRuntime,
    ...(workdirs.length > 0 ? { workdirs } : {}),
    parentSelection,
    prompt: wrappedPrompt,
    promptId: `side-question-${randomUUID()}`,
    modelPurpose: 'side_question',
    querySource: 'side_question',
    systemPrompt: effectiveSystemPrompt,
    messages: cacheSafeQuerySnapshot
      ? undefined
      : appendSideQuestionHistory(messages, history, historyModel),
    preProjectedMessages: snapshotContext,
    maxTurns: 1,
    signal,
    customContext: customContext ?? getCustomContextFromContext(),
    toolRegistry, // parent schemas for cache alignment （キャッシュ位置を揃えるための親のスキーマ）
    toolExecutor: params.config.getToolExecutor(),
    executionDisabled: true,
    toolChoice: 'none', // API-level constraint: model cannot emit tool_use blocks （API レベルの制約: モデルは tool_use ブロックを出せない）
    // 【補足】skipCacheWrite: 使い捨ての質問をキャッシュに書き込まず、親のキャッシュを読むだけにする。
    skipCacheWrite: true,
    sessionId,
  });

  const collected = await collectQueryResults(generator, onEvent);

  // 【補足】中断（ユーザーのキャンセル）なら AbortError として呼び出し側へ例外で伝える。
  if (collected.terminal.reason === 'abort') {
    throw (
      collected.terminal.error ??
      new DOMException('Side question cancelled', 'AbortError')
    );
  }

  const extracted = extractSideQuestionResponse(collected.messages);
  const requestFailed = collected.terminal.reason === 'error';

  // 【補足】回答テキストが無く要求自体が失敗していたら、エラーメッセージ（無ければ定型文）を回答の代わりに返す。
  let textContent = extracted.textContent;
  if (!textContent && requestFailed) {
    const errorMessage = collected.terminal.error?.message?.trim();
    textContent = errorMessage
      ? formatApiError(errorMessage)
      : SIDE_QUESTION_FAILURE_RESPONSE;
  }

  return {
    textContent,
    totalUsage: collected.totalUsage,
    synthetic: extracted.synthetic || requestFailed,
  };
}

function formatApiError(message: string): string {
  return `(API error: ${message})`;
}

// 【補足】過去のサイド質問を user/assistant のメッセージ対に変換して履歴の末尾に追加する。
// 使用量は空の値（cloneUsage()）を snake_case → camelCase に詰め替えて入れている（即時関数で変換）。
function appendSideQuestionHistory(
  messages: readonly Message[] | undefined,
  history: readonly SideQuestionHistoryEntry[] | undefined,
  model: string,
): Message[] {
  const result = [...(messages ?? [])];
  for (const entry of history ?? []) {
    result.push(createUserMessage(entry.question));
    const response = entry.fallback_notice
      ? `${entry.response}\n\n${entry.fallback_notice}`
      : entry.response;
    result.push(
      createAssistantMessage({
        messageId: randomUUID(),

        blocks: [{ type: 'text', text: response }],

        model,
        stopReason: 'end_turn',

        usage: ((value) => ({
          inputTokens: value.input_tokens,
          outputTokens: value.output_tokens,
          cacheReadInputTokens: value.cache_read_input_tokens,
          cacheCreationInputTokens: value.cache_creation_input_tokens,
        }))(cloneUsage()),
      }),
    );
  }
  return result;
}

// ---------------------------------------------------------------------------
// Response extraction
// （応答テキストを取り出す処理）
// ---------------------------------------------------------------------------

/**
 * Extracts the text response from the side question's messages.
 *
 * Handles:
 * - Normal text blocks from assistant messages, joined by blank lines
 * - API failures, which arrive as synthetic assistant messages flagged
 *   `isApiErrorMessage`; their text is shown alone as `(API error: …)` so a
 *   partial answer is never glued to the error
 * - Detects tool_use blocks (model attempted a tool call despite being denied)
 *   and returns a user-friendly message explaining the limitation
 * - Skips thinking blocks (model may still emit them)
 * - Falls back to empty string if no text content found
 *
 * 日本語
 * サイド質問のメッセージ群から回答テキストを取り出す。扱うケース:
 * - アシスタントメッセージの通常のテキストブロック（空行区切りで連結）
 * - API 失敗: `isApiErrorMessage` 付きの合成アシスタントメッセージとして届く。そのテキストだけを
 *   `(API error: …)` として表示し、途中までの回答とエラーがくっつかないようにする
 * - tool_use ブロックの検出（拒否されているのにモデルがツール呼び出しを試みた）時は、制約を説明する
 *   分かりやすいメッセージを返す
 * - thinking ブロックはスキップする（モデルが出すことはある）
 * - テキストが無ければ空文字列にフォールバックする
 */
function extractSideQuestionResponse(messages: Message[]): {
  textContent: string;
  synthetic: boolean;
} {
  const textParts: string[] = [];
  let toolUseName: string | null = null;
  let apiErrorText: string | null = null;

  for (const message of messages) {
    if (message.type !== 'assistant') continue;

    const content = message.message.content;
    if (!Array.isArray(content)) continue;

    const messageText: string[] = [];
    for (const block of content) {
      if (block == null) continue;
      if (block.type === 'text' && 'text' in block) {
        messageText.push((block as { type: 'text'; text: string }).text);
      } else if (block.type === 'tool_use' && 'name' in block && !toolUseName) {
        toolUseName = (block as { type: 'tool_use'; name: string }).name;
      }
    }

    if (message.isApiErrorMessage === true) {
      apiErrorText = messageText.join('\n\n').trim();
      continue;
    }
    textParts.push(...messageText);
  }

  if (apiErrorText !== null) {
    return {
      textContent: apiErrorText
        ? formatApiError(apiErrorText)
        : SIDE_QUESTION_FAILURE_RESPONSE,
      synthetic: true,
    };
  }

  const text = textParts.join('\n\n').trim();

  // If the model produced text content, return it (text takes priority) （モデルがテキストを出していればそれを返す（テキストが優先））
  if (text) return { textContent: text, synthetic: false };

  // If no text but a tool_use was attempted, inform the user clearly （テキストが無くツール呼び出しを試みていた場合は、その旨をユーザーに明確に伝える）
  if (toolUseName) {
    return {
      textContent: `(The model tried to call ${toolUseName} instead of answering directly. Try rephrasing or ask in the main conversation.)`,
      synthetic: true,
    };
  }

  return { textContent: '', synthetic: false };
}
