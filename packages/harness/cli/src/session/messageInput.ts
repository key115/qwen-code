/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: メッセージの content（文字列・コンテンツブロック配列・その他）を
// 正規化するユーティリティ。LLM API のメッセージ形式では content が単なる文字列のことも
// [{ type: 'text', text: ... }, { type: 'image', ... }] のようなブロック配列のこともあるため、
// どちらでも同じように扱えるようにする。
// 呼び出し元: packages/harness/cli/src/ui/session/sessionInput.ts（extractContentBlocks）、
// packages/harness/cli/src/ui/hooks/useLocalTuiSessionOrchestrator.ts（extractText）。

// 【補足】content をブロック配列に揃える。文字列は 1 つの text ブロックに包み（空文字なら空配列）、
// 配列は type を持つオブジェクトだけを残す。`(part): part is {...}` は filter 用の型ガードで、
// 結果の配列の要素型を絞り込む。`content == null` は null と undefined の両方に一致する。
export function extractContentBlocks(
  content: unknown,
): Array<{ type: string; [key: string]: unknown }> {
  if (content == null) return [];
  if (typeof content === 'string') {
    return content ? [{ type: 'text', text: content }] : [];
  }
  if (Array.isArray(content)) {
    return content.filter(
      (part): part is { type: string; [key: string]: unknown } =>
        part != null && typeof part === 'object' && 'type' in part,
    );
  }
  return [];
}

// 【補足】content からテキストだけを連結して取り出す（画像等の非テキストブロックは無視）。
export function extractText(content: unknown): string {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part: unknown) => {
        if (part != null && typeof part === 'object' && 'text' in part) {
          const textVal = (part as { text: unknown }).text;
          return typeof textVal === 'string' ? textVal : '';
        }
        return '';
      })
      .filter(Boolean)
      .join('');
  }
  return String(content);
}
