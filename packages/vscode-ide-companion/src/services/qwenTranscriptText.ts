/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - CLI が保存するセッション記録（~/.qwen 配下の JSONL トランスクリプト）の 1 レコードから、
//   画面表示や検索用のプレーンテキストを取り出す小さなユーティリティ。
// - 呼び出し元: packages/vscode-ide-companion/src/services/qwenSessionReader.ts（セッション一覧・プレビュー）、
//   packages/vscode-ide-companion/src/services/qwenAgentManager.ts（セッション読み込み）。
// - ユーザー発言は、フック（hooks）が注入した追加コンテキストを表示から除外する必要があるため、
//   core の projectUserTranscriptForDisplay()（packages/core/src/utils/transcript-records.ts）に判断を任せる。
import { projectUserTranscriptForDisplay } from '@qwen-code/qwen-code-core';

// 【補足】JSONL から読んだ生のレコード。外部ファイル由来で形が保証されないため、
// 各フィールドは unknown（Java の Object に近いが、使う前に型チェックが必須）で受ける。
type QwenTextRecord = {
  type?: unknown;
  message?: unknown;
  systemPayload?: unknown;
};

// 【補足】`value is Record<...>` は型述語（type predicate）。true を返した分岐では
// 呼び出し側で value がその型として扱われる（ユーザー定義の型ガード）。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function messageParts(message: unknown): readonly unknown[] {
  if (!isRecord(message) || !Array.isArray(message.parts)) return [];
  return message.parts;
}

// 【補足】Gemini 形式の parts 配列（{ text } や { data } を持つ要素の並び）から文字列だけを集め、
// 改行で連結する。text を優先し、無ければ data（文字列の場合のみ）を使う。画像などは無視される。
function partsToText(parts: readonly unknown[]): string {
  const texts: string[] = [];
  for (const part of parts) {
    if (!isRecord(part)) continue;
    if (typeof part.text === 'string') {
      texts.push(part.text);
    } else if (typeof part.data === 'string') {
      texts.push(part.data);
    }
  }
  return texts.join('\n');
}

// 【補足】メッセージ（{ parts: [...] }）をそのままテキスト化する。フィルタは一切しない。
export function qwenContentToText(message: unknown): string {
  return partsToText(messageParts(message));
}

// 【補足】レコード 1 件をテキスト化する。
// 1. user 以外（assistant など）→ parts をそのままテキスト化
// 2. user → core の投影処理で「ユーザーに見せるべき内容」を求め、
//    displayText（ユーザーが実際に入力した文字列）があればそれを、無ければ残った parts をテキスト化
// これがないと、フックが付け足したシステム向けコンテキストがユーザー発言として表示されてしまう。
export function qwenRecordToText(record: QwenTextRecord): string {
  if (record.type !== 'user') return qwenContentToText(record.message);

  const projection = projectUserTranscriptForDisplay({
    message: { parts: messageParts(record.message) },
    systemPayload: record.systemPayload,
  });
  return projection.displayText ?? partsToText(projection.parts);
}
