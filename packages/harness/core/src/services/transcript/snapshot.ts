/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Descriptor-based comparisons also work where path stat and fd stat differ. （ファイルディスクリプタ（fd）ベースで比較するので、パス経由の stat と fd 経由の stat が食い違う環境でも正しく判定できる。） */
// 【補足】このファイルの役割: トランスクリプト（会話履歴 JSONL ファイル）の「スナップショット」比較ユーティリティ。
// スナップショットとは、ある時点のファイルの device / inode / size / mtime / ctime の組で、
// 「読み込んだ時点から別プロセスがファイルを書き換えていないか」を検出するために使う。
// 主な呼び出し元:
// - store.ts（resume 時に読み込んだファイルが変わっていないかの確認）
// - resume-reader.ts（読み取り中に別の書き込みが入っていないかの検証）
// - packages/harness/cli/src/thread-manager/thread-session/threadSession.ts、
//   packages/harness/cli/src/utils/resumeSessionData.ts（セッション再開候補の同一性確認）
// TranscriptFileSnapshot 型自体は scanner.ts で定義されている。
import * as fs from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { isNodeError } from '../../utils/errors.js';
import type { TranscriptFileSnapshot } from './scanner.js';

// 【補足】保存済みスナップショットと、今取得した fs.Stats（ファイルのメタ情報）が同じ版かを判定する。
// device + inode が同じ＝同じ実体ファイル（リネームや置き換えで別ファイルになっていない）、
// size + mtime が同じ＝内容が追記・変更されていない、という考え方。
// ctime（inode 変更時刻）は古いスナップショットに無い場合があるので、未記録なら比較を省く。
export function sameTranscriptSnapshot(
  snapshot: TranscriptFileSnapshot,
  stat: Stats,
): boolean {
  return (
    snapshot.device === stat.dev &&
    snapshot.inode === stat.ino &&
    snapshot.size === stat.size &&
    snapshot.modifiedTimeMs === stat.mtimeMs &&
    (snapshot.changedTimeMs === undefined ||
      snapshot.changedTimeMs === stat.ctimeMs)
  );
}

/** 两个 descriptor 快照是否同一版本；任一侧缺少 ctime 时跳过 ctime 比较。 （2 つの fd ベースのスナップショットが同じ版かを判定する。どちらか一方に ctime が無い場合は ctime の比較を省く。） */
export function sameTranscriptSnapshots(
  left: TranscriptFileSnapshot,
  right: TranscriptFileSnapshot,
): boolean {
  return (
    left.device === right.device &&
    left.inode === right.inode &&
    left.size === right.size &&
    left.modifiedTimeMs === right.modifiedTimeMs &&
    (left.changedTimeMs === undefined ||
      right.changedTimeMs === undefined ||
      left.changedTimeMs === right.changedTimeMs)
  );
}

/** Undefined is the expected state of a new, not-yet-created transcript. （snapshot が undefined なのは「まだ作成されていない新規トランスクリプト」を期待している状態を意味する。） */
// 【補足】ファイルパスを実際に開き、現在の状態が期待スナップショットと一致するかを返す。
// 判定表:
// 1. ファイルが存在しない（ENOENT）: snapshot が undefined なら true（まだ無いのが期待どおり）、あれば false（消えた）
// 2. ファイルが存在する: snapshot が undefined なら false（無いはずが誰かが作った）、
//    あれば fd の stat と比較して一致すれば true
// ENOENT 以外のエラー（権限など）はそのまま呼び出し元へ投げる。
// handle は finally で必ず close する（Java の try-with-resources に相当する後始末）。
export async function matchesTranscriptSnapshot(
  filePath: string,
  snapshot: TranscriptFileSnapshot | undefined,
): Promise<boolean> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(filePath, 'r');
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return !snapshot;
    throw error;
  }
  try {
    return (
      snapshot !== undefined &&
      sameTranscriptSnapshot(snapshot, await handle.stat())
    );
  } finally {
    await handle.close();
  }
}
