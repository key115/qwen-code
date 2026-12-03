/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TranscriptEntry } from '../entry/transcript-entry.js';

// 【補足】このファイルの役割: 「transcript への書き込みが確定（コミット）した」ことを受け取る
// コールバック関数の型。WriterCoordinator.addCommitObserver() で登録し、AppendChannel が
// 物理書き込みに成功するたびに呼ばれる。用途は【推測】書き込まれたエントリを UI や外部へ通知・同期すること。
// 型エイリアス（type X = (...) => ...）で関数の形を定義している。Java の関数型インターフェースに相当。
// 戻り値が `void | Promise<void>` なので同期関数・async 関数のどちらでも登録できる。

/** Receives the exact entries covered by one successful physical write. （1 回の物理書き込み成功でディスクに書かれたエントリを、過不足なくそのまま受け取る。） */
export type TranscriptCommitObserver = (
  filePath: string,
  entries: readonly TranscriptEntry[],
) => void | Promise<void>;
