/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  getDisplayablePromptText,
  isSyntheticPromptText,
} from '@qwen-code/core';

// 【補足】このファイルの役割: 会話記録（transcript）に保存されたユーザーメッセージの content から、
// 画面に表示すべきテキストと画像を取り出す。content は「文字列」または
// 「{ type: 'text' | 'image', ... } のブロック配列」のどちらか（LLM API のメッセージ形式）で、
// 型が保証されないため unknown で受け取り、実行時に一つずつ型を確かめている。
// 主な呼び出し元: ui/session/sessionDisplayState.ts、ui/session/localTuiSessionAdapter.ts
// （セッション再開時などに履歴を画面へ復元する処理）。

// 【補足】テキストブロックを取り出し、core の getDisplayablePromptText() で内部用のコンテキスト
// ブロック（システムが自動付与した情報）を除いた上で改行連結する。空白だけなら '' を返す。
// `.filter((block): block is string => ...)` は型ガード付きのフィルターで、
// 以降の配列型を (string | undefined)[] から string[] に絞り込む（Java にはない TypeScript の型推論機能）。
export function extractDisplayableUserText(content: unknown): string {
  const text = extractUserTextBlocks(content)
    .map((block) => getDisplayablePromptText(block))
    .filter((block): block is string => block !== undefined)
    .join('\n');
  return text.trim() ? text : '';
}

export interface DisplayableUserContent {
  text: string;
  images: Array<{ media_type: string; data: string; blob_id?: string }>;
}

// 【補足】テキストに加えて画像ブロックも抽出する。画像のソースは 2 種類:
// - base64: 画像データ本体を文字列で埋め込んだもの → data にそのまま入れる
// - blob_ref: 別途保存された画像への参照 ID → data は空にして blob_id だけ持つ
//   （表示側が blob_id で実データを取りに行く想定【推測】。media_type 不明時は image/png とみなす）
// 不正な形のブロックは continue で黙って読み飛ばし、壊れた記録でも表示が落ちないようにしている。
export function extractDisplayableUserContent(
  content: unknown,
): DisplayableUserContent {
  const text = extractDisplayableUserText(content);
  const images: DisplayableUserContent['images'] = [];

  if (Array.isArray(content)) {
    for (const block of content) {
      if (block == null || typeof block !== 'object') continue;
      if ((block as { type?: unknown }).type !== 'image') continue;
      const source = (block as { source?: unknown }).source;
      if (source == null || typeof source !== 'object') continue;
      const sourceRecord = source as Record<string, unknown>;
      const mediaType = sourceRecord['media_type'];
      const data = sourceRecord['data'];
      const blobId = sourceRecord['blob_id'];
      if (
        sourceRecord['type'] === 'base64' &&
        typeof mediaType === 'string' &&
        typeof data === 'string'
      ) {
        images.push({
          media_type: mediaType,
          data,
        });
      } else if (
        sourceRecord['type'] === 'blob_ref' &&
        typeof blobId === 'string'
      ) {
        images.push({
          media_type: typeof mediaType === 'string' ? mediaType : 'image/png',
          data: '',
          blob_id: blobId,
        });
      }
    }
  }

  return { text, images };
}

// 【補足】記録上は「ユーザー発言」でも、実際にはシステムが自動で挿入したメッセージ
// （synthetic。例: 中断やツール結果の通知など、core の SYNTHETIC_MESSAGES に登録された定型文）かを判定する。
// isSynthetic フラグが立っているか、テキストが定型文に一致すれば true。
// true の場合、呼び出し元（ui/session/sessionDisplayState.ts）はユーザー発言として表示しない【推測】。
export function isSyntheticUserPayload(
  payload: Record<string, unknown>,
): boolean {
  if (payload['isSynthetic'] === true) {
    return true;
  }

  const message = payload['message'];
  if (message == null || typeof message !== 'object') {
    return false;
  }

  const content = (message as { content?: unknown }).content;
  return extractUserTextBlocks(content).some((text) =>
    isSyntheticPromptText(text),
  );
}

// 【補足】content からテキストを前後空白を除いて配列で取り出す内部関数。
// 文字列ならそれ自体を、配列なら type === 'text' のブロックの text を集め、空文字は捨てる
// （.filter(Boolean) は falsy な値、ここでは '' を除外する JavaScript の定番イディオム）。
function extractUserTextBlocks(content: unknown): string[] {
  if (typeof content === 'string') {
    const text = content.trim();
    return text ? [text] : [];
  }

  if (!Array.isArray(content)) {
    return [];
  }

  return content
    .map((block) => {
      if (
        block &&
        typeof block === 'object' &&
        (block as { type?: unknown }).type === 'text' &&
        typeof (block as { text?: unknown }).text === 'string'
      ) {
        return (block as { text: string }).text.trim();
      }
      return '';
    })
    .filter(Boolean);
}
