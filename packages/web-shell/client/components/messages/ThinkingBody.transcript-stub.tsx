/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ThinkingBody.tsx のトランスクリプト（読み取り専用ログ）ビルド用の差し替え版。
// packages/web-shell/vite.lib.config.ts の TRANSCRIPT_STUBS で `--mode transcript` 時に
// ThinkingBody.tsx の代わりに解決される。トランスクリプトには mod（ModAssistantMessage.tsx の
// ModThinkingBody）による思考本文の書き換え機能が無いため、Context を使わず常に Markdown で描画する。
// 呼び出し元は本体と同じく AssistantMessage.tsx の ThinkingMessage と ToolGroup.tsx。
// export の名前とシグネチャ（戻り値の形）を本体と揃える必要がある点に注意。
import { Markdown } from './Markdown';
import type { ThinkingBodyProps } from './ThinkingBody';

// 【補足】本体の useThinkingBodyRewrite() と同じ `[rewritten, onRewrittenChange]` の形を返す。
// 書き換えは起こらないので常に「書き換えなし（false）」・コールバックなし（undefined）。
// `as const` でタプル型（readonly [false, undefined]）として推論させる（Java には無い、配列リテラルの型を固定する構文）。
export function useThinkingBodyRewrite() {
  return [false, undefined] as const;
}

// 【補足】トランスクリプト版の思考本文。差し替え Context を見ずに常に Markdown で描画する。
export function ThinkingBody({ content, isStreaming }: ThinkingBodyProps) {
  return (
    <Markdown content={content} source="thinking" isStreaming={isStreaming} />
  );
}
