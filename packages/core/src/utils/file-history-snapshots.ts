/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  FileHistorySnapshot,
  SerializedFileHistorySnapshot,
} from '../services/fileHistoryService.js';

// 【補足】このファイルの役割: 会話からユーザーのプロンプト（ターン）を削除したとき、
// 対応するファイル履歴スナップショット（巻き戻し用のファイルバックアップ）も取り除く。
// 主な利用箇所: packages/core/src/utils/message-group-deletion.ts、
// packages/cli/src/acp-integration/session/Session.ts。
// ジェネリクス `<T extends A | B>` により、実行時オブジェクトでもシリアライズ済み形式でも
// 同じ関数で処理でき、戻り値も入力と同じ型 T になる。
// flatMap で「削除なら []、残すなら [要素]」を返すことで、filter と map を 1 パスで行っている。

export function removeFileHistorySnapshots<
  T extends FileHistorySnapshot | SerializedFileHistorySnapshot,
>(snapshots: readonly T[], removedPromptIds: ReadonlySet<string>): T[] {
  return snapshots.flatMap((snapshot, index) => {
    if (removedPromptIds.has(snapshot.promptId)) return [];
    const next = snapshots[index + 1];
    // Keep the original diff endpoint, never a deleted turn's rewind identity.
    // 元の差分の終点（diff endpoint）は保持するが、削除されたターンの巻き戻し用の識別情報は決して引き継がない。
    // 【補足】このスナップショットの「変更後」状態は、本来は次のターンのスナップショットの
    // trackedFileBackups（そのターン開始時点＝このターン終了時点のバックアップ）で表される。
    // 次のターンが削除される場合はその情報が失われるので、diffAfterBackups として自分に写し取っておく。
    return [
      !snapshot.diffAfterBackups && next && removedPromptIds.has(next.promptId)
        ? { ...snapshot, diffAfterBackups: next.trackedFileBackups }
        : snapshot,
    ];
  });
}
