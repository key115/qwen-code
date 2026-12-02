/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/export jsonl` の出力形式を担うフォーマッター。
// 正規化済みの ExportSessionData を JSON Lines（1 行 = 1 JSON オブジェクト）に変換する。
// 1 行目はセッションのメタデータ（type: 'session_metadata'）、2 行目以降は各メッセージ。
// 行単位で処理できるので、jq や行ストリーム処理・ログ取り込みツールで扱いやすい。
// 呼び出し元: packages/cli/src/ui/commands/exportCommand.ts の exportSessionAction()（format: 'toJsonl'）、
// packages/cli/src/serve/server/session-export.ts の EXPORT_FORMATS。

import type { ExportSessionData } from '../types.js';

/**
 * Converts ExportSessionData to JSONL (JSON Lines) format.
 * Each message is output as a separate JSON object on its own line.
 *
 * 日本語
 * ExportSessionData を JSONL（JSON Lines）形式に変換する。
 * 各メッセージを、それぞれ 1 行の独立した JSON オブジェクトとして出力する。
 */
export function toJsonl(sessionData: ExportSessionData): string {
  const lines: string[] = [];
  const sourceMetadata = sessionData.metadata;

  // Add session metadata as the first line
  // セッションのメタデータを 1 行目として追加する
  // 【補足】Record<string, unknown> は「文字列キー → 任意の値」の辞書型（Java の Map<String, Object> 相当）。
  // 値が存在する項目だけを後から追加していくため、固定の型ではなく辞書型にしている。
  const metadata: Record<string, unknown> = {
    type: 'session_metadata',
    sessionId: sessionData.sessionId,
    startTime: sessionData.startTime,
  };

  // Add all metadata fields if available
  // 利用可能なメタデータ項目をすべて追加する
  // 【補足】`?.`（オプショナルチェーン）は metadata 自体が undefined でも例外にせず undefined を返す。
  // 文字列項目は truthy 判定（空文字も除外）、数値項目は 0 を残したいので `!== undefined` で判定している。
  if (sourceMetadata?.exportTime) {
    metadata['exportTime'] = sourceMetadata.exportTime;
  }
  if (sourceMetadata?.cwd) {
    metadata['cwd'] = sourceMetadata.cwd;
  }
  if (sourceMetadata?.gitRepo) {
    metadata['gitRepo'] = sourceMetadata.gitRepo;
  }
  if (sourceMetadata?.gitBranch) {
    metadata['gitBranch'] = sourceMetadata.gitBranch;
  }
  if (sourceMetadata?.model) {
    metadata['model'] = sourceMetadata.model;
  }
  if (sourceMetadata?.channel) {
    metadata['channel'] = sourceMetadata.channel;
  }
  if (sourceMetadata?.promptCount !== undefined) {
    metadata['promptCount'] = sourceMetadata.promptCount;
  }
  if (sourceMetadata?.contextUsagePercent !== undefined) {
    metadata['contextUsagePercent'] = sourceMetadata.contextUsagePercent;
  }
  if (sourceMetadata?.contextWindowSize !== undefined) {
    metadata['contextWindowSize'] = sourceMetadata.contextWindowSize;
  }
  if (sourceMetadata?.totalTokens !== undefined) {
    metadata['totalTokens'] = sourceMetadata.totalTokens;
  }
  if (sourceMetadata?.filesWritten !== undefined) {
    metadata['filesWritten'] = sourceMetadata.filesWritten;
  }
  if (sourceMetadata?.linesAdded !== undefined) {
    metadata['linesAdded'] = sourceMetadata.linesAdded;
  }
  if (sourceMetadata?.linesRemoved !== undefined) {
    metadata['linesRemoved'] = sourceMetadata.linesRemoved;
  }
  if (sourceMetadata?.uniqueFiles && sourceMetadata.uniqueFiles.length > 0) {
    metadata['uniqueFiles'] = sourceMetadata.uniqueFiles;
  }

  lines.push(JSON.stringify(metadata));

  // Add each message as a separate line
  // 各メッセージを別々の行として追加する
  // 【補足】JSON.stringify はインデント指定なしなので改行を含まない 1 行の JSON になる
  // （文字列中の改行は \n にエスケープされる）。これが JSONL の 1 行 1 レコードを保証する。
  for (const message of sessionData.messages) {
    lines.push(JSON.stringify(message));
  }

  return lines.join('\n');
}
