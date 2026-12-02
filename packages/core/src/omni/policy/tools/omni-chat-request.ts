/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared OpenAI-compatible streaming chat.completions request for the
 * omni "model-call" policy tools (caption / OCR / segment understanding)
 * — the tools whose output is MODEL-GENERATED TEXT about a media input,
 * as opposed to a media derivative (the ffmpeg/sharp tools) or an ASR
 * transcript (omni_transcribe_audio, which keeps its own audio-only
 * request helper with chunked-segment machinery).
 *
 * One request shape: media content parts (image_url / video_url /
 * input_audio data URIs) followed by the instruction text, streamed SSE
 * response assembled by the same delta-content parser the ASR tool uses
 * (DashScope compatible-mode omni models only support streaming).
 * Non-2xx statuses come back as `HTTP <status>` only: raw upstream
 * bodies must not reach model-visible content.
 *
 * 日本語
 * omni の「モデル呼び出し型」ポリシーツール（キャプション / OCR / セグメント理解）が
 * 共有する、OpenAI 互換のストリーミング chat.completions リクエスト。
 * これらは出力が「メディア入力についてモデルが生成したテキスト」であるツール群で、
 * メディアの派生物を出力するツール（ffmpeg/sharp 系）や ASR 文字起こし
 * （omni_transcribe_audio。分割セグメント処理を持つ音声専用のリクエストヘルパーを
 * 独自に保持している）とは区別される。
 *
 * リクエスト形状は 1 種類: メディアのコンテンツパート（image_url / video_url /
 * input_audio の data URI）の後に指示テキストを置き、SSE でストリーミングされた
 * レスポンスを ASR ツールと同じ delta-content パーサーで組み立てる
 * （DashScope の compatible-mode の omni モデルはストリーミングのみ対応のため）。
 * 2xx 以外のステータスは `HTTP <status>` だけを返す。上流の生のレスポンス本文を
 * モデルから見えるコンテンツに混入させてはならないため。
 */

// 【補足】このファイルの役割: 補助モデル（例: qwen3-omni-flash）へ直接 HTTP で
// chat.completions を投げる共通関数 requestOmniChatCompletion() を提供する。
// 主な呼び出し元: caption-image.ts / caption-audio.ts / ocr-image.ts /
// understand-video-segments.ts（同ディレクトリ）。メインのエージェントモデルとの通信
// （ContentGenerator 経由）とは別経路であり、そのため使用量ログも usage-log.ts の
// appendOmniUsageLog() で自前に記録する。

import { parseSseCompletion } from './transcribe-audio.js';
import { appendOmniUsageLog } from './usage-log.js';

/** One media content part of the request. `url`/`data` are base64 data
 * URIs (or, for operators pointing at reachable hosts, plain URLs).
 * （リクエスト内のメディアコンテンツパート 1 つ分。`url`/`data` は base64 の data URI
 * （運用者が到達可能なホストを指定している場合は通常の URL でもよい）。）
 * 【補足】`type` をキーにした判別可能ユニオン（discriminated union）。Java の
 * sealed interface + record に近く、switch で `type` を見ると各分岐で型が絞り込まれる。 */
export type OmniChatMediaPart =
  | { type: 'image_url'; url: string }
  | { type: 'video_url'; url: string }
  | { type: 'input_audio'; data: string; format: string };

export interface OmniChatRequestOptions {
  model: string;
  /** OpenAI-compatible endpoint base URL. （OpenAI 互換エンドポイントのベース URL） */
  baseUrl: string;
  apiKey: string;
  /** Instruction text placed AFTER the media parts. （メディアパートの「後ろ」に置く指示テキスト） */
  prompt: string;
  media: OmniChatMediaPart[];
  timeoutMs: number;
  signal: AbortSignal;
  /** Optional response cap forwarded as `max_tokens`. （`max_tokens` として送る任意の応答上限） */
  maxTokens?: number;
  /** Tool name for OMNI_USAGE_LOG attribution (eval instrumentation). （OMNI_USAGE_LOG でどのツールの呼び出しかを記録するためのツール名。評価用の計測） */
  tool?: string;
}

/** Serialize one media part to the wire shape of its content type. （メディアパート 1 つを、そのコンテンツ種別に応じた送信形式（wire shape）に変換する） */
function serializeMediaPart(part: OmniChatMediaPart): Record<string, unknown> {
  switch (part.type) {
    case 'image_url':
      return { type: 'image_url', image_url: { url: part.url } };
    case 'video_url':
      return { type: 'video_url', video_url: { url: part.url } };
    case 'input_audio':
      return {
        type: 'input_audio',
        input_audio: { data: part.data, format: part.format },
      };
    default: {
      // 【補足】網羅性チェック（exhaustiveness check）。ユニオンに新しい type を追加して
      // case を書き忘れると、ここで `never` への代入がコンパイルエラーになる。
      const exhaustive: never = part;
      throw new Error(`unknown media part type ${String(exhaustive)}`);
    }
  }
}

/**
 * POST one streaming chat.completions request and assemble the delta
 * text. Returns `{ok: false, error}` for HTTP failures; transport
 * exceptions (including the timeout's TimeoutError) propagate to the
 * caller, whose catch-tail maps them onto the uniform error ToolResult.
 *
 * 日本語
 * ストリーミングの chat.completions リクエストを 1 回 POST し、delta のテキストを
 * 組み立てる。HTTP 失敗時は `{ok: false, error}` を返す。通信例外（タイムアウトによる
 * TimeoutError を含む）は呼び出し元へそのまま伝播し、呼び出し元の末尾の catch が
 * 統一形式のエラー ToolResult に変換する。
 *
 * 【補足】処理の流れ:
 * 1. 呼び出し元の中断シグナル（AbortSignal）とタイムアウト用シグナルを
 *    AbortSignal.any() で合成し、どちらか先に発火した方で fetch を中断する。
 * 2. content 配列を「メディアパート → 指示テキスト」の順で組み立てる。
 * 3. stream: true + include_usage で POST（usage は最後のチャンクに載る）。
 * 4. SSE 本文全体を text として読み、transcribe-audio.ts の parseSseCompletion() で
 *    テキストと usage を取り出し、usage をログに追記して trim 済みテキストを返す。
 * 戻り値は `ok` で判別するユニオン型（Result 型風）。
 */
export async function requestOmniChatCompletion(
  options: OmniChatRequestOptions,
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const requestSignal = AbortSignal.any([
    options.signal,
    AbortSignal.timeout(options.timeoutMs),
  ]);
  const content: Array<Record<string, unknown>> = [
    ...options.media.map(serializeMediaPart),
    { type: 'text', text: options.prompt },
  ];
  const response = await fetch(
    `${options.baseUrl.replace(/\/+$/, '')}/chat/completions`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${options.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: options.model,
        modalities: ['text'],
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: 'user', content }],
        // 【補足】条件付きスプレッド: maxTokens 指定時だけ max_tokens キーを含める。
        ...(options.maxTokens !== undefined
          ? { max_tokens: options.maxTokens }
          : {}),
      }),
      signal: requestSignal,
    },
  );
  if (!response.ok) {
    return { ok: false, error: `HTTP ${response.status}` };
  }
  const { text, usage } = parseSseCompletion(await response.text());
  appendOmniUsageLog(options.model, usage, options.tool);
  return { ok: true, text: text.trim() };
}
