/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { TranscriptFileSnapshot } from './scanner.js';
import { sameTranscriptSnapshots } from './snapshot.js';

// 【補足】このファイルの役割: snapshot.ts の sameTranscriptSnapshots() の単体テスト。
// トランスクリプト（会話履歴 JSONL ファイル）の「スナップショット」とは、ファイルの
// device / inode / size / mtime / ctime を記録したもので、「読み込んだ時点のファイルと
// 今のファイルが同じ版か」を判定するのに使う。
// 本番では packages/harness/cli/src/utils/resumeSessionData.ts が、/resume で選んだ
// セッションのファイルが読み込み中に他プロセスから書き換えられていないかの確認に使う。
// ※ テスト名（it の文字列）は中国語なので、各 it の直前に日本語で意味を書いている。

// 【補足】テスト用のスナップショットを作るファクトリ。既定値に overrides を上書きする。
// Partial<T> は「T の全プロパティを省略可能にした型」（TypeScript のユーティリティ型）。

function snapshot(
  overrides: Partial<TranscriptFileSnapshot> = {},
): TranscriptFileSnapshot {
  return {
    device: 1,
    inode: 2,
    size: 3,
    modifiedTimeMs: 4,
    changedTimeMs: 5,
    ...overrides,
  };
}

describe('sameTranscriptSnapshots', () => {
  // 【補足】「全項目が一致すれば同じ版とみなす」ことを確認する基本ケース。
  it('descriptor 一致时视为同一版本', () => {
    expect(sameTranscriptSnapshots(snapshot(), snapshot())).toBe(true);
  });

  // 【補足】「どちらか一方に ctime（状態変更時刻）が無ければ ctime の比較は省略する」ことを確認。
  // 環境や取得経路によって ctime が取れない場合があり、そのせいで別版と誤判定しないため。
  it('任一侧缺少 ctime 时跳过 ctime 比较', () => {
    expect(
      sameTranscriptSnapshots(snapshot({ changedTimeMs: undefined }), snapshot()),
    ).toBe(true);
    expect(
      sameTranscriptSnapshots(snapshot(), snapshot({ changedTimeMs: undefined })),
    ).toBe(true);
  });

  // 【補足】「サイズ・更新時刻（mtime）・ctime のいずれかが違えば別版と判定する」ことを確認。
  // 追記や上書きを見逃すと、古い内容のまま再開（resume）して履歴が食い違うおそれがある。
  it('身份、大小或时间变化时拒绝', () => {
    expect(sameTranscriptSnapshots(snapshot(), snapshot({ size: 4 }))).toBe(
      false,
    );
    expect(
      sameTranscriptSnapshots(snapshot(), snapshot({ modifiedTimeMs: 6 })),
    ).toBe(false);
    expect(
      sameTranscriptSnapshots(snapshot(), snapshot({ changedTimeMs: 7 })),
    ).toBe(false);
  });
});
