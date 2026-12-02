/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP（Agent Client Protocol）の writeTextFile 要求の _meta に
// 「この書き込みはどの組み込みツール（write_file / edit など）から来たか」という印（marker）を
// 付けたり読み取ったりする小さなユーティリティ。
// - 付与側: packages/cli/src/acp-integration/service/filesystem.ts の writeTextFile() が
//   buildToolWriteOriginMeta() で _meta を組み立てて送信する。
// - 読取側: packages/cli/src/serve/bridge-file-system-adapter.ts の writeText() が
//   parseToolWriteOriginMeta() で印を検証し、ツール由来の書き込みだけを特別な経路
//   （同一ホストでのワークスペース外書き込み許可）へ回す。
// 印の形式が厳密でないと誤って特権経路に入るため、パース側は形を厳しくチェックする。
import type { WriteTextFileRequest } from '@agentclientprotocol/sdk';

// 【補足】_meta 内で使うキー名。`as const` で型をリテラル型 'qwen-code/tool-write-origin' に固定する
// （Java の static final String に近いが、型レベルでも値が固定される点が異なる）。
export const TOOL_WRITE_ORIGIN_META_KEY =
  'qwen-code/tool-write-origin' as const;

// 【補足】書き込み元として許可されるツール名の一覧。`as const` で読み取り専用タプルにし、
// 下の ToolWriteOrigin 型（'write_file' | 'edit' | ... のユニオン型）を配列から導出している。
export const TOOL_WRITE_ORIGINS = [
  'write_file',
  'edit',
  'notebook_edit',
  'shell_sed_edit',
] as const;

export type ToolWriteOrigin = (typeof TOOL_WRITE_ORIGINS)[number];

const TOOL_WRITE_ORIGIN_SET: ReadonlySet<string> = new Set(TOOL_WRITE_ORIGINS);

// 【補足】既存の _meta をコピーし、書き込み元の印を付け直した新しい _meta を返す。
// 1. 呼び出し元由来の _meta に同名キーが紛れ込んでいても必ず一度削除する（偽装防止）。
// 2. source が指定されていれば { version: 1, source } を設定する。
// 3. 結果が空オブジェクトなら undefined を返し、送信時に _meta 自体を省略できるようにする。
export function buildToolWriteOriginMeta(
  meta: WriteTextFileRequest['_meta'],
  source: ToolWriteOrigin | undefined,
): WriteTextFileRequest['_meta'] {
  const sanitized = { ...meta };
  delete sanitized[TOOL_WRITE_ORIGIN_META_KEY];
  if (source !== undefined) {
    sanitized[TOOL_WRITE_ORIGIN_META_KEY] = { version: 1, source };
  }
  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

// 【補足】_meta から書き込み元の印を取り出す。次の条件をすべて満たすときだけツール名を返し、
// それ以外は undefined（=ツール由来とはみなさない）:
// - 値がプレーンなオブジェクト（null・配列ではない）
// - キーがちょうど version と source の 2 つだけ（余計なキーがあれば拒否）
// - version === 1 かつ source が TOOL_WRITE_ORIGINS のいずれか
// Object.hasOwn はプロトタイプ経由の継承プロパティを除外するためのチェック。
export function parseToolWriteOriginMeta(
  meta: WriteTextFileRequest['_meta'],
): ToolWriteOrigin | undefined {
  const marker = meta?.[TOOL_WRITE_ORIGIN_META_KEY];
  if (typeof marker !== 'object' || marker === null || Array.isArray(marker)) {
    return undefined;
  }
  const keys = Object.keys(marker);
  if (
    keys.length !== 2 ||
    !Object.hasOwn(marker, 'version') ||
    !Object.hasOwn(marker, 'source')
  ) {
    return undefined;
  }
  const record = marker as Record<string, unknown>;
  return record['version'] === 1 &&
    typeof record['source'] === 'string' &&
    TOOL_WRITE_ORIGIN_SET.has(record['source'])
    ? (record['source'] as ToolWriteOrigin)
    : undefined;
}
