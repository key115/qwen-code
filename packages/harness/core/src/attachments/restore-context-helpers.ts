/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッション再開（resume）や圧縮後に、トランスクリプトに保存された
// 添付から AttachmentToolUseContext の状態（読み込み済みファイル、SessionStart フック出力の既読集合、
// 告知済みの名前集合など）を復元するための共通ヘルパー群。
// 主な呼び出し元: attachments/models/file-attachments.ts（restoreReadFileState）,
// attachments/models/hook-attachments.ts（rememberSessionStartHookOutput）,
// attachments/models/agent-attachments.ts / mcp-attachments.ts（applyNameDelta）,
// attachments/transcript-state.ts（attachmentReadMetadata）。
import { resolve } from 'node:path';
import {
  HOOK_OUTPUT_SPILL_PATH_PREFIX,
  HookEventName,
} from '../hooks/types.js';
import { sha1 } from '../utils/paths.js';
import type { AttachmentToolUseContext } from './types.js';

// 【補足】古いバージョンが書いたデータでも安全に読めるよう、型を unknown にしておき
// typeof で検査してから使う（Java でいう Object を instanceof で確認してからキャストする発想に近い）。
/** Historical fields remain unknown until checked at the restoration boundary. （過去のトランスクリプト由来のフィールドは、復元の境界で検査するまで unknown 型のまま扱う） */
interface FileReadAttachmentData {
  type: string;
  filename?: unknown;
  mtime?: unknown;
  offset?: unknown;
  limit?: unknown;
  truncated?: unknown;
  isPartialView?: unknown;
  contentNotInModelContext?: unknown;
}

// 【補足】添付の種類と保存フィールドから、readFileState に記録する読み込みメタデータを導出する。
// - isPartialView: 範囲指定（offset/limit）・切り詰め・既読参照のいずれかなら「部分表示」扱い
//   （部分表示のファイルは、後続の編集ツールが「全文を読んだ」とみなさない判断材料になる）【推測】
// - contentNotInModelContext: 既読通知（already_read_file）や編集通知（edited_text_file）は
//   ファイル本文をモデルのコンテキストに含めないので true
export function attachmentReadMetadata(attachment: FileReadAttachmentData) {
  const isReadReference = attachment.type === 'already_read_file';
  const offset = attachment.offset;
  const limit = attachment.limit;
  return {
    offset: typeof offset === 'number' ? offset : undefined,
    limit: typeof limit === 'number' ? limit : undefined,
    isPartialView:
      attachment['offset'] !== undefined ||
      attachment['limit'] !== undefined ||
      isReadReference ||
      attachment['truncated'] === true ||
      attachment['isPartialView'] === true,
    contentNotInModelContext:
      isReadReference ||
      attachment.type === 'edited_text_file' ||
      attachment['contentNotInModelContext'] === true,
  };
}

// 【補足】ファイル系添付 1 件から ctx.readFileState（絶対パス → 読み込み状態の Map）を復元する。
// filename・content が文字列でなければ何もしない。相対パスは cwd を基準に絶対パス化する。
export function restoreReadFileState(
  ctx: AttachmentToolUseContext,
  attachment: FileReadAttachmentData,
  content: unknown,
  cwd: string,
): void {
  const filename = attachment['filename'];
  if (typeof filename !== 'string' || typeof content !== 'string') return;
  const filePath = resolve(cwd, filename);
  const isReadReference = attachment.type === 'already_read_file';
  // A deduplication notice adds no new file contents to model context.
  // 重複排除の通知は、モデルのコンテキストに新しいファイル内容を追加しない。
  // 【補足】そのため既に状態があるなら、通知側の（空の）情報で上書きしない。
  if (isReadReference && ctx.readFileState.has(filePath)) return;
  const mtime = attachment['mtime'];
  ctx.readFileState.set(filePath, {
    content,
    timestamp: typeof mtime === 'number' && Number.isFinite(mtime) ? mtime : 0,
    ...attachmentReadMetadata(attachment),
  });
}

/**
 * Stable identity for a SessionStart hook payload. Truncated output embeds a
 * per-run spill path, so that path is normalised away before hashing.
 *
 * 日本語
 * SessionStart フックのペイロードを識別する安定したキー。切り詰められた出力には実行ごとに
 * 異なる退避ファイル（spill）のパスが埋め込まれるので、ハッシュ化の前にそのパス部分を正規化して取り除く。
 *
 * 【補足】HOOK_OUTPUT_SPILL_PATH_PREFIX（'Full output saved to: '）以降を行末まで
 * '<persisted>' に置換し、SHA-1 を取る。attachments/generators/hook-generators.ts でも
 * 同じ指紋を使って、同一内容の SessionStart 出力を二重に注入しないようにしている。
 */
export function sessionStartHookOutputFingerprint(output: string): string {
  const normalized = output.replace(
    new RegExp(`(${HOOK_OUTPUT_SPILL_PATH_PREFIX}).*$`, 'gm'),
    '$1<persisted>',
  );
  return sha1(normalized);
}

// 【補足】復元時に SessionStart フックの出力を「既に注入済み」として ctx.seenSessionStartHookOutputs に記録する。
// フックイベント名は新形式（HookEventName.SessionStart）と旧形式（'session_start'）の両方を受け付ける。
// 空白のみの出力は記録しない。
export function rememberSessionStartHookOutput(
  ctx: AttachmentToolUseContext,
  hookEvent: unknown,
  output: string,
): void {
  if (
    hookEvent !== HookEventName.SessionStart &&
    hookEvent !== 'session_start'
  ) {
    return;
  }
  if (output.trim().length === 0) return;
  ctx.seenSessionStartHookOutputs.add(
    sessionStartHookOutputFingerprint(output),
  );
}

// 【補足】差分（added / removed）を名前集合 target に適用する。告知済みエージェント種別や
// MCP サーバー名などの集合を、トランスクリプト上の差分添付から再構築するのに使われる。
export function applyNameDelta(
  target: Set<string>,
  added: unknown,
  removed: unknown,
): void {
  for (const name of stringArray(added)) target.add(name);
  for (const name of stringArray(removed)) target.delete(name);
}

// 【補足】unknown な値から文字列要素だけを取り出す。配列でなければ空配列。
// `(item): item is string => ...` は型ガード（type predicate）で、filter 後の型を string[] に絞り込む。
export function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}
