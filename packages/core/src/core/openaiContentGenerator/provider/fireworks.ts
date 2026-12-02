/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type OpenAI from 'openai';
import type { ContentGeneratorConfig } from '../../contentGenerator.js';
import { DefaultOpenAICompatibleProvider } from './default.js';

// 【補足】このファイルの役割: Fireworks の OpenAI 互換 API 向けプロバイダー。
// 既定プロバイダー（default.ts）が qwen3 系モデルで `reasoning_content` を `reasoning` に
// 複製（ミラー）する処理を、送信直前に取り消す。../index.ts の determineProvider() で
// isFireworksProvider() が true のときに選ばれる。

const FIREWORKS_API_HOST = 'api.fireworks.ai';

/**
 * Hostname-only detection: Fireworks serves third-party model names
 * (`accounts/fireworks/models/qwen3p8-max`), so a model-name fallback
 * would misroute other providers' models.
 *
 * 日本語
 * ホスト名のみで判定する。Fireworks は他社のモデル名
 * （`accounts/fireworks/models/qwen3p8-max`）で提供しているため、モデル名による
 * フォールバック判定を入れると他プロバイダーのモデルを誤判定してしまう。
 */
export function isFireworksProvider(config: ContentGeneratorConfig): boolean {
  const baseUrl = config.baseUrl ?? '';
  if (!baseUrl) return false;

  try {
    const hostname = new URL(baseUrl).hostname.toLowerCase();
    return (
      hostname === FIREWORKS_API_HOST ||
      hostname.endsWith(`.${FIREWORKS_API_HOST}`)
    );
  } catch {
    return false;
  }
}

/**
 * Fireworks' OpenAI-compatible endpoint accepts the non-standard
 * `messages[].reasoning_content` field on input but rejects the mirrored
 * `reasoning` field with HTTP 400 (`Extra inputs are not permitted, field:
 * 'messages[N].reasoning'`, issue #11657). The default provider mirrors
 * `reasoning_content` into `reasoning` for any model whose name contains
 * "qwen3" — a family match that does not establish the endpoint accepts
 * the extra field — so multi-turn tool-call continuation with Qwen3
 * thinking models fails on Fireworks. Undo the mirror at the outbound
 * request boundary, exactly where the default provider applies it; shared
 * conversation history is never mutated and `reasoning_content` (which
 * Fireworks documents for reasoning replay) is preserved.
 *
 * 日本語
 * Fireworks の OpenAI 互換エンドポイントは、入力側の非標準フィールド
 * `messages[].reasoning_content` は受け付けるが、そのミラーである `reasoning` フィールドは
 * HTTP 400（`Extra inputs are not permitted, field: 'messages[N].reasoning'`、issue #11657）で拒否する。
 * 既定プロバイダーはモデル名に "qwen3" を含むモデルについて `reasoning_content` を
 * `reasoning` にミラーする。これはモデルファミリーによる一致にすぎず、エンドポイントが
 * その追加フィールドを受け付けることを保証しない。そのため Qwen3 の思考モデルを使った
 * 複数ターンのツール呼び出しの継続が Fireworks では失敗する。既定プロバイダーがミラーを
 * 適用するのと同じ「送信リクエストの境界」でそれを取り消す。共有の会話履歴は一切変更せず、
 * `reasoning_content`（Fireworks が思考の再送用として文書化しているもの）は保持する。
 */
export class FireworksOpenAICompatibleProvider extends DefaultOpenAICompatibleProvider {
  static isFireworksProvider = isFireworksProvider;

  override buildRequest(
    request: OpenAI.Chat.ChatCompletionCreateParams,
    userPromptId: string,
  ): OpenAI.Chat.ChatCompletionCreateParams {
    const baseRequest = super.buildRequest(request, userPromptId);

    return {
      ...baseRequest,
      messages: baseRequest.messages.map(unmirrorReasoningField),
    };
  }
}

type AssistantMessageWithReasoningFields = {
  reasoning_content?: string | null;
  reasoning?: string | null;
};

// The mirror the default provider added is recognizable by construction:
// `reasoning` is a non-empty string equal to `reasoning_content` on an
// assistant message. Only that exact copy is dropped; a `reasoning` field
// the caller set itself (distinct value) is left alone, and empty/null
// mirrors are harmless on the wire but removed for shape parity with what
// Fireworks would have received had the mirror never run.
//
// 日本語
// 既定プロバイダーが付けたミラーは構造から見分けられる: アシスタントメッセージ上で
// `reasoning` が `reasoning_content` と等しい空でない文字列であること。その完全なコピーだけを
// 削除する。呼び出し側が自分で設定した（値が異なる）`reasoning` フィールドには触れない。
// 空文字/null のミラーは送信しても無害だが、ミラーが実行されなかった場合に Fireworks が
// 受け取ったはずの形と揃えるために削除する。
//
// 【注意: 実装との差異】実装は `typeof assistant.reasoning !== 'string'` なら何もしないため、
// null のミラー（reasoning と reasoning_content が両方 null）は削除されない。また空文字同士の
// 場合は削除される（コメント冒頭の「空でない文字列」という条件とは異なる）。
// 【補足】`const { reasoning: _drop, ...rest } = ...` は分割代入＋残余（rest）構文で、
// reasoning プロパティだけを除いた新しいオブジェクト rest を作る（_drop は未使用変数）。
function unmirrorReasoningField(
  message: OpenAI.Chat.ChatCompletionMessageParam,
): OpenAI.Chat.ChatCompletionMessageParam {
  if (message.role !== 'assistant') {
    return message;
  }

  const assistant = message as typeof message &
    AssistantMessageWithReasoningFields;
  if (assistant.reasoning !== assistant.reasoning_content) {
    return message;
  }
  if (typeof assistant.reasoning !== 'string') {
    return message;
  }

  const { reasoning: _drop, ...rest } = assistant as typeof assistant & {
    reasoning?: string;
  };
  return rest as OpenAI.Chat.ChatCompletionMessageParam;
}
