/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Collects injection sources for one tool_use and emits ordered
 * ToolResultMessage[].
 *
 * Order: pre-hook context → tool_result → post-hook context →
 * supplementary messages → stop. Callers must invoke methods in this order;
 * the builder does not re-sort.
 *
 * 日本語
 * 1 つの tool_use に対する各注入元（injection source）を集め、順序付きの
 * ToolResultMessage[] を出力する。
 *
 * 順序: 事前フック（pre-hook）コンテキスト → tool_result → 事後フック（post-hook）コンテキスト →
 * 補足メッセージ（supplementary）→ 停止（stop）。呼び出し側はこの順でメソッドを呼ぶこと。
 * ビルダーは並べ替えを行わない。
 */

// 【補足】このファイルの役割:
// 1. ツールの生の出力（@google/genai の PartListUnion 形式）を、プロバイダー非依存の
//    ToolResultContent（tool-result-message.ts）に変換する関数群（partListUnionToContent など）。
// 2. 1 回のツール呼び出し分の結果メッセージを組み立てる ToolUseResultBuilder（Builder パターン）。
// 主な呼び出し元: tools/streaming-tool-executor.ts（ツール実行後に build() して resultMessages を作る）、
// tool-executor/streaming/streaming-tool-executor.ts、compression-v2/post-compact-finalize.ts。
// 各 add* メソッドは `this` を返すのでメソッドチェーンで書ける（Java の StringBuilder と同じ感覚）。

import type {
  ToolResultMessage,
  ContextModifierEntry,
  ToolResultContent,
  ToolResultContentPart,
} from './tool-result-message.js';
import type { NewToolMessage } from './tools.js';
import type {
  PreToolUseHookResult,
  PostToolUseHookResult,
} from './hook-types.js';
import type { ToolUseContext } from './tool-types.js';
import {
  isSupportedImageMediaType,
  normalizeImageMediaType,
  unsupportedImagePlaceholder,
} from '../utils/supportedImageTypes.js';

/**
 * 将工具返回的 inlineData 转为工具域图片或不支持格式的文本占位。
 * Reads fields via property access to avoid unsafe type assertions.
 *
 * 日本語
 * ツールが返した inlineData を、ツール領域の画像部品に変換する。対応していない形式なら
 * テキストのプレースホルダーに置き換える。
 * 安全でない型アサーション（`as` キャスト）を避けるため、プロパティアクセスでフィールドを読む。
 *
 * 【補足】mimeType が無い場合は 'image/png' とみなす。モデルが受け付けない形式（例: image/tiff）を
 * そのまま送ると API エラーになるため、unsupportedImagePlaceholder() の説明文に差し替える。
 */
export function inlineDataToImagePart(inlineData: {
  data?: string;
  mimeType?: string;
}): ToolResultContentPart {
  const mediaType = inlineData.mimeType ?? 'image/png';
  if (!isSupportedImageMediaType(mediaType)) {
    return { type: 'text', text: unsupportedImagePlaceholder(mediaType) };
  }
  return {
    type: 'image',
    source: {
      type: 'base64',
      mediaType: normalizeImageMediaType(mediaType),
      data: inlineData.data ?? '',
    },
  };
}

// 【補足】fileData（URI 参照のファイル）を画像部品に変換する。戻り値は次の 3 通り:
// - 対応画像形式 → URL 参照の画像部品
// - image/* だが非対応形式 → 説明テキストのプレースホルダー
// - URI/MIME が無い、または画像以外（PDF 等）→ null（呼び出し側で捨てられる）
export function fileDataToImagePart(fileData: {
  fileUri?: string;
  mimeType?: string;
}): ToolResultContentPart | null {
  if (!fileData.fileUri || !fileData.mimeType) {
    return null;
  }
  if (!isSupportedImageMediaType(fileData.mimeType)) {
    return fileData.mimeType.toLowerCase().startsWith('image/')
      ? {
          type: 'text',
          text: unsupportedImagePlaceholder(fileData.mimeType),
        }
      : null;
  }
  return {
    type: 'image',
    source: {
      type: 'url',
      url: fileData.fileUri,
    },
  };
}

/**
 * Convert PartListUnion (from @google/genai) to the ToolResultContentPart
 * format used in ToolConversationMessage.
 *
 * Handles: string, Part[], single Part object.
 *
 * Exported for use by StreamingToolExecutor and other consumers that
 * need to produce ToolResultMessage content from raw tool output.
 *
 * 日本語
 * @google/genai の PartListUnion を、ToolConversationMessage で使う
 * ToolResultContentPart 形式に変換する。
 *
 * 対応する入力: 文字列、Part の配列、単一の Part オブジェクト。
 *
 * 生のツール出力から ToolResultMessage の内容を作る必要がある StreamingToolExecutor などの
 * 利用側のために export している。
 *
 * 【補足】PartListUnion は Gemini SDK 由来の「文字列 | Part | (文字列|Part)[]」のユニオン型。
 * ツール実装はこの形式で llmContent を返すため、ここでプロバイダー非依存の形に正規化する。
 * 変換ルール:
 * 1. 文字列 → そのまま返す。
 * 2. 配列 → 各要素を text / inlineData / fileData に応じて部品化。それ以外（functionCall 等）は捨てる。
 *    結果が空なら '(no content)' を返す（空の tool_result を送らないため）。
 * 3. 単一 Part → text なら文字列、画像なら 1 要素配列、それ以外は JSON 文字列化して情報を落とさない。
 * `'text' in p` はプロパティ存在チェックで、TypeScript ではこれ自体が型ガード（narrowing）として働く。
 */
export function partListUnionToContent(
  plu: import('@google/genai').PartListUnion,
): ToolResultContent {
  if (typeof plu === 'string') return plu;

  if (Array.isArray(plu)) {
    const parts: ToolResultContentPart[] = [];
    for (const p of plu) {
      if (typeof p === 'string') {
        parts.push({ type: 'text', text: p });
      } else if ('text' in p && typeof p.text === 'string') {
        parts.push({ type: 'text', text: p.text });
      } else if ('inlineData' in p && p.inlineData?.data) {
        parts.push(inlineDataToImagePart(p.inlineData));
      } else if ('fileData' in p && p.fileData) {
        const imagePart = fileDataToImagePart(p.fileData);
        if (imagePart) {
          parts.push(imagePart);
        }
      }
    }
    return parts.length > 0 ? parts : '(no content)';
  }

  // Single Part object
  // 単一の Part オブジェクトの場合
  if (typeof plu === 'object' && plu !== null) {
    if ('text' in plu && typeof plu.text === 'string') return plu.text;
    if ('inlineData' in plu && plu.inlineData?.data) {
      return [inlineDataToImagePart(plu.inlineData)];
    }
    if ('fileData' in plu && plu.fileData) {
      const imagePart = fileDataToImagePart(plu.fileData);
      if (imagePart) {
        return [imagePart];
      }
    }
    return JSON.stringify(plu);
  }

  return String(plu);
}

// ---------------------------------------------------------------------------
// Builder
// （ビルダー）
// ---------------------------------------------------------------------------

// 【補足】1 回のツール呼び出し（toolCallId）専用の使い捨てビルダー。
// constructor の `private readonly toolCallId` はパラメータプロパティ（parameter property）という
// TypeScript 独自の省略記法で、フィールド宣言と代入を同時に行う（Java のコンストラクタで this.x = x と書く手間が不要）。
export class ToolUseResultBuilder {
  private readonly messages: ToolResultMessage[] = [];
  private contextModifierFn:
    | ((ctx: ToolUseContext) => ToolUseContext)
    | undefined;

  constructor(
    private readonly toolCallId: string,
    private readonly toolName: string,
  ) {}

  // -- [1] Pre-hook context (P2 — collected for future system-reminder) --
  // （[1] 事前フックのコンテキスト。P2: 将来の system-reminder 用に収集している）

  /**
   * Inject pre-hook additional context as a hook_context message.
   * Position: before tool_result.
   *
   * 日本語
   * PreToolUse フックの追加コンテキストを hook_context メッセージとして注入する。
   * 位置: tool_result の前。additionalContext が無ければ何もしない。
   */
  addPreHookContext(hookResult: PreToolUseHookResult | undefined): this {
    if (!hookResult?.additionalContext) return this;
    this.messages.push({
      message: {
        type: 'hook_context',
        source: `PreToolUse:${this.toolName}`,
        text: hookResult.additionalContext,
      },
    });
    return this;
  }

  // -- [2] Tool result (core) --
  // （[2] ツール結果。中核部分）

  /**
   * Set the primary tool_result message.
   * Position: after pre-hook context, before post-hook context.
   *
   * 日本語
   * 主たる tool_result メッセージを設定する。
   * 位置: 事前フックコンテキストの後、事後フックコンテキストの前。
   *
   * 【補足】contextModifier は tool_result メッセージに添付されると同時に、getContextModifier() 用に
   * フィールドにも保持される（STE が全メッセージを走査せずに取り出せるようにするため）。
   *
   * @param content  - The tool result content (text or structured parts).（ツール結果の内容。テキストまたは構造化部品）
   * @param isError  - Whether this result represents an error.（この結果がエラーを表すか）
   * @param contextModifier - Optional modifier for the ToolUseContext.（ToolUseContext を変更する任意の関数）
   */
  addToolResult(
    content: ToolResultContent,
    isError: boolean,
    contextModifier?: (ctx: ToolUseContext) => ToolUseContext,
  ): this {
    this.contextModifierFn = contextModifier;

    const modifierEntry: ContextModifierEntry | undefined = contextModifier
      ? { toolCallId: this.toolCallId, modifyContext: contextModifier }
      : undefined;

    this.messages.push({
      message: {
        type: 'tool_result',
        toolCallId: this.toolCallId,
        content,
        isError,
      },
      contextModifier: modifierEntry,
    });
    return this;
  }

  // -- [3] Post-hook context (P2 — collected for future system-reminder) --
  // （[3] 事後フックのコンテキスト。P2: 将来の system-reminder 用に収集している）

  /**
   * Inject post-hook additional contexts as hook_context messages.
   * Position: after tool_result, before newMessages.
   *
   * 日本語
   * PostToolUse フックの追加コンテキスト（複数可）を hook_context メッセージとして注入する。
   * 位置: tool_result の後、newMessages の前。
   */
  addPostHookContext(hookResult: PostToolUseHookResult | undefined): this {
    return this.pushHookContextMessages(
      'PostToolUse',
      hookResult?.additionalContexts,
    );
  }

  // 【補足】ツールが失敗した場合に走る PostToolUseFailure フックの追加コンテキストを注入する。
  // source の接頭辞が 'PostToolUseFailure' になる点以外は addPostHookContext と同じ。
  addPostFailureHookContext(additionalContexts: string[] | undefined): this {
    return this.pushHookContextMessages(
      'PostToolUseFailure',
      additionalContexts,
    );
  }

  private pushHookContextMessages(
    sourcePrefix: string,
    additionalContexts: string[] | undefined,
  ): this {
    if (!additionalContexts) return this;
    for (const ctx of additionalContexts) {
      this.messages.push({
        message: {
          type: 'hook_context',
          source: `${sourcePrefix}:${this.toolName}`,
          text: ctx,
        },
      });
    }
    return this;
  }

  // -- [4] Supplementary (newMessages) --
  // （[4] 補足メッセージ。newMessages 由来）

  /**
   * Append supplementary messages from ToolResult.newMessages.
   * Position: after all hook contexts, before stop.
   *
   * These produce independent messages in conversation history. Tool images
   * must already be present in the primary tool_result content.
   *
   * 日本語
   * ToolResult.newMessages の補足メッセージを追加する。
   * 位置: すべてのフックコンテキストの後、stop の前。
   *
   * これらは会話履歴で独立したメッセージになる。ツールの画像は
   * 主たる tool_result の内容に既に含まれていなければならない。
   */
  addNewMessages(newMessages: NewToolMessage[] | undefined): this {
    if (!newMessages?.length) return this;
    for (const msg of newMessages) {
      const content = partListUnionToContent(msg.content);
      this.messages.push({
        message: {
          type: 'supplementary',
          content,
        },
      });
    }
    return this;
  }

  // -- [5] Stop --
  // （[5] 停止）

  /**
   * Append a stop message requesting the agent loop to cease inference.
   * Position: last.
   *
   * 日本語
   * エージェントループに推論の停止を求める stop メッセージを追加する。
   * 位置: 最後。
   * 【補足】tools/streaming-tool-executor.ts で、ツール結果の endsTurn が true のときに呼ばれる。
   */
  addStop(reason: string): this {
    this.messages.push({
      message: { type: 'stop', reason },
    });
    return this;
  }

  // -- Output --
  // （最終出力を取り出すメソッド）

  /**
   * Produce the final ordered ToolResultMessage[].
   * Returns a defensive copy so the builder can be discarded.
   *
   * 日本語
   * 最終的な順序付き ToolResultMessage[] を生成する。
   * ビルダーを破棄できるよう、防御的コピー（defensive copy）を返す。
   * 【補足】`[...this.messages]` はスプレッド構文による浅いコピー（Java の new ArrayList<>(list) 相当）。
   */
  build(): ToolResultMessage[] {
    return [...this.messages];
  }

  /**
   * Retrieve the context modifier function (if any tool_result carried one).
   * Used by the STE to apply serial context modification without
   * iterating over all messages.
   *
   * 日本語
   * コンテキスト変更関数を取り出す（tool_result がそれを持っていた場合）。
   * STE が全メッセージを走査せずに、逐次ツール用のコンテキスト変更を適用するために使う。
   */
  getContextModifier(): ((ctx: ToolUseContext) => ToolUseContext) | undefined {
    return this.contextModifierFn;
  }
}
