// 【補足】このファイルの役割: フック（Stop など）の入力に載せる「コンテキストウィンドウ使用率」データを組み立てる。
// 例: コンテキストウィンドウ 128,000 トークン中、入力 32,000 トークンなら context_usage = 0.25。
// フック側（ユーザーのスクリプト）はこれを見て「残りが少ないので要約を促す」等の判断ができる。
// 主な呼び出し元: packages/core/src/core/client.ts、packages/core/src/config/config.ts、
// packages/cli/src/acp-integration/session/Session.ts。
import type { ContextUsageData } from './types.js';

// 【補足】ウィンドウサイズが不明・0 以下・非有限、または入力トークン数が 0 以下・非有限なら undefined
// （＝フック入力にこの情報を含めない）。キー名がスネークケースなのは、フックに渡す JSON の形式に合わせているため。
export function buildContextUsage(
  contextWindowSize: number | undefined,
  inputTokens: number,
): ContextUsageData | undefined {
  if (
    !contextWindowSize ||
    !Number.isFinite(contextWindowSize) ||
    contextWindowSize <= 0 ||
    !Number.isFinite(inputTokens) ||
    inputTokens <= 0
  ) {
    return undefined;
  }
  return {
    context_usage: inputTokens / contextWindowSize,
    context_limit: contextWindowSize,
    input_tokens: inputTokens,
  };
}
