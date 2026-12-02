/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Eval instrumentation for the omni "model-call" policy tools
 * (transcribe / caption / OCR / segment understanding). These tools issue
 * their own OpenAI-compatible chat.completions requests to auxiliary
 * models (e.g. qwen3-omni-flash) and therefore bypass
 * LoggingContentGenerator, whose OMNI_USAGE_LOG writer only sees the main
 * agent model. Without this, a headless `-p` run's token total silently
 * omits every auxiliary-model call, understating the pipeline's real cost.
 *
 * Same JSONL line shape as LoggingContentGenerator's writer
 * (model/inputTokens/outputTokens/totalTokens/ts) so one harness parser
 * totals both, plus an optional `tool` tag for attribution. Opt-in via the
 * OMNI_USAGE_LOG env var; best-effort — a logging failure must never break
 * a tool call.
 *
 * 日本語
 * omni の「モデル呼び出し型」ポリシーツール（文字起こし / キャプション / OCR /
 * セグメント理解）向けの評価用計測。これらのツールは補助モデル（例: qwen3-omni-flash）に
 * 対して独自に OpenAI 互換の chat.completions リクエストを発行するため、
 * LoggingContentGenerator を経由しない。LoggingContentGenerator の OMNI_USAGE_LOG
 * 書き込みはメインのエージェントモデルしか見ていない。これが無いと、ヘッドレスの `-p`
 * 実行のトークン合計から補助モデル呼び出しが黙って抜け落ち、パイプラインの実コストを
 * 過小評価してしまう。
 *
 * 出力は LoggingContentGenerator の書き込みと同じ JSONL 行形式
 * （model/inputTokens/outputTokens/totalTokens/ts）なので、1 つのハーネス用パーサーで
 * 両方を合計できる。加えて帰属のための任意の `tool` タグを持つ。OMNI_USAGE_LOG 環境変数で
 * 有効化するオプトイン方式で、ベストエフォート — ログ失敗でツール呼び出しを壊してはならない。
 */

// 【補足】このファイルの役割: appendOmniUsageLog() を提供する。呼び出し元は
// omni-chat-request.ts の requestOmniChatCompletion() と transcribe-audio.ts。
// 【注意: 実装との差異】上の説明は LoggingContentGenerator 側にも OMNI_USAGE_LOG の
// 書き込みがあると述べているが、このリポジトリ時点では packages/core/src 内で
// OMNI_USAGE_LOG を参照するのはこのファイルと omni-chat-request.ts だけで、
// packages/core/src/core/loggingContentGenerator/ には該当コードが見当たらない。

import { appendFileSync } from 'node:fs';

/** OpenAI-compatible `usage` block from a chat.completions response.
 * `cached_tokens` (the prompt-cache hit) is reported either nested under
 * `prompt_tokens_details` (OpenAI standard) or at the top level (some
 * DashScope models) — both are read.
 * （chat.completions レスポンスの OpenAI 互換 `usage` ブロック。
 * `cached_tokens`（プロンプトキャッシュのヒット数）は `prompt_tokens_details` の下に
 * ネスト（OpenAI 標準）されるか、トップレベル（一部の DashScope モデル）に置かれるため、
 * 両方を読む。） */
export interface OpenAiUsage {
  prompt_tokens?: number | null;
  completion_tokens?: number | null;
  total_tokens?: number | null;
  cached_tokens?: number | null;
  prompt_tokens_details?: { cached_tokens?: number | null } | null;
}

/**
 * Append one usage line to OMNI_USAGE_LOG if the env var is set. `usage`
 * is the OpenAI-shaped block (snake_case) returned by the auxiliary model;
 * absent when the upstream response carried no usage (e.g. a stream that
 * did not honor stream_options.include_usage) — in that case nothing is
 * logged rather than a line of nulls.
 *
 * 日本語
 * OMNI_USAGE_LOG 環境変数が設定されていれば、使用量を 1 行追記する。`usage` は補助モデルが
 * 返した OpenAI 形式（snake_case）のブロック。上流レスポンスに usage が無い場合
 * （例: stream_options.include_usage を尊重しないストリーム）は undefined で、その場合は
 * null だらけの行を書くのではなく何も記録しない。
 *
 * 【補足】appendFileSync による同期書き込み。1 行ずつの追記なので JSONL として
 * 後から集計しやすい。`??` は null/undefined のときだけ右辺を使う演算子（0 は保持される）。
 */
export function appendOmniUsageLog(
  model: string,
  usage: OpenAiUsage | undefined,
  tool?: string,
): void {
  const usageLogPath = process.env['OMNI_USAGE_LOG'];
  if (!usageLogPath || !usage) return;
  const cachedInputTokens =
    usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens ?? null;
  try {
    appendFileSync(
      usageLogPath,
      JSON.stringify({
        model,
        ...(tool !== undefined ? { tool } : {}),
        inputTokens: usage.prompt_tokens ?? null,
        outputTokens: usage.completion_tokens ?? null,
        totalTokens: usage.total_tokens ?? null,
        cachedInputTokens,
        ts: Date.now(),
      }) + '\n',
    );
  } catch {
    // ignore — instrumentation must never break a tool call
    // 無視する — 計測処理がツール呼び出しを壊してはならない
  }
}
