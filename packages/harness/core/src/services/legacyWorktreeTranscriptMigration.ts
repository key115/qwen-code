/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 旧バージョンが Git worktree 側のディレクトリ配下に保存していた
// セッション記録（transcript、JSONL ファイル）を、元の作業ディレクトリ（originalCwd）基準の
// 正規の保存場所へ移し替える（1 回限りの移行処理）。
// 呼び出し元: packages/harness/cli/src/thread-manager/thread-session/threadSession.ts と
// packages/harness/cli/src/ui/hooks/useLocalTuiSessionOrchestrator.ts のセッション再開（resume）処理。
// 実際のファイル移動は呼び出し側が渡す relocate（transcriptWriter.relocate）が担当し、
// このファイルは「移すべきか」の判定と失敗時の握りつぶしだけを行う。
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { getSessionTranscriptPath } from './transcript-paths.js';
import { runLogger } from '../utils/runLogger.js';
import { isNodeError } from '../utils/errors.js';

// 【補足】移行リクエスト。sessionId: 対象セッション、selectedPath: 再開時に選ばれた既存 JSONL のパス、
// originalCwd: worktree に入る前の元ディレクトリ（移行先の基準）。
export interface LegacyWorktreeTranscriptMigrationRequest {
  sessionId: string;
  selectedPath: string;
  originalCwd: string;
  /** Writer 已打开后执行的排他迁移；底层负责并发与回滚。 （Writer（記録書き込み器）を開いた後に実行する排他的な移行処理。並行性とロールバックは下位層が担当する。） */
  relocate: (originalCwd: string) => Promise<void>;
}

// 【補足】パス比較用の正規化。resolve で絶対パス化し、Unicode を NFC に揃える
// （macOS のファイル名は NFD で返ることがあり、見た目が同じでも文字列比較が一致しないため）。
function normalizeFilePath(filePath: string): string {
  return path.resolve(filePath).normalize('NFC');
}

/**
 * 只收敛 Resolver 已选中的历史 JSONL。目标冲突或 I/O 失败时保留当前
 * Writer，不覆盖、不合并，也不删除任一副本。
 *
 * 日本語
 * Resolver（再開対象の解決処理）がすでに選んだ過去の JSONL だけを集約する。移行先が衝突したり
 * I/O が失敗したりした場合は、現在の Writer をそのまま残し、上書きも結合もせず、どちらのコピーも削除しない。
 * 【補足】処理の流れ:
 * 1. 移行先（originalCwd 基準のパス）が既に選択中のパスと同じなら何もしない。
 * 2. JSONL と同じ場所にある `<sessionId>/` ディレクトリ（関連成果物）に中身があれば移行しない。
 * 3. それ以外は relocate を呼んで移動する。
 * どのエラーも debug ログに出して握りつぶす（移行に失敗してもセッション再開自体は続けたいため）。
 */
export async function migrateLegacyWorktreeTranscript(
  request: LegacyWorktreeTranscriptMigrationRequest,
): Promise<void> {
  const targetPath = getSessionTranscriptPath(
    request.originalCwd,
    request.sessionId,
  );
  if (
    normalizeFilePath(targetPath) === normalizeFilePath(request.selectedPath)
  ) {
    return;
  }

  try {
    // 关联产物不能与主 JSONL 分步移动：部分复制失败会失去恢复来源，
    // 目标同 ID 副本也不能混合。保留整份历史会话，由 Writer 精确路径定位产物。
    // 【補足・上の中国語コメントの訳】関連成果物を主 JSONL と別々に移動してはいけない。
    // 一部のコピーが失敗すると復元元を失うし、移行先にある同じ ID のコピーと混ぜることもできない。
    // 過去のセッションは丸ごと残し、Writer が正確なパスで成果物の位置を特定する。
    const artifactsDir = path.join(
      path.dirname(request.selectedPath),
      request.sessionId,
    );
    const artifacts = await fs.readdir(artifactsDir).catch((error: unknown) => {
      if (isNodeError(error) && error.code === 'ENOENT') return [];
      throw error;
    });
    if (artifacts.length > 0) {
      runLogger.debug(
        '[worktree-legacy] retaining selected transcript with associated artifacts',
      );
      return;
    }
    await request.relocate(request.originalCwd);
  } catch (error) {
    runLogger.debug(
      `[worktree-legacy] transcript migration skipped: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
